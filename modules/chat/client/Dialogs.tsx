import { CHAT_SECTION_MAX_NAME, type ChatPerson, type ChatSectionView, type ConversationView, type EphemeralPolicy, type HistoryGrant, type HistoryMode } from "@open-workspace/chat-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { rememberPick } from "@open-workspace/client-core/people/directory";
import { composing } from "@open-workspace/client-core/text";
import { PeopleList, usePeopleSearch, type PickerEntry } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { RecipientPicker } from "@open-workspace/client-core/people/RecipientPicker";
import type { Recipient } from "@open-workspace/core/recipient";
import { FileAccessDialog } from "@open-workspace/client-core/files/FileAccessDialog";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import type { FileAccessCheck } from "@open-workspace/core/file-sending";
import { Button } from "@open-workspace/client-core/ui/Button";
import { X } from "@open-workspace/client-core/ui/icons";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { chatApi, openRecipient, type FileCheck, type Member } from "./api";
import { ConversationCoverEditor } from "./ConversationCoverEditor";
import { Avatar, External, personCardOf } from "./Message";
import { SpaceAgentMember } from "./SpaceAgent";
import { chatExternalPolicy, chatSuggestions, type ChatPickerEntry } from "./people";
import "./chat.css";

/* The dialogs of Chat, in the arrangement of Google Chat's: a title, the fields, and text buttons on the right. */

export function Dialog({ title, onClose, children, wide, navigation, className = "", focus }: { navigation?: ReactNode; title: ReactNode; onClose: () => void; children: ReactNode; wide?: boolean; className?: string; focus?: RefObject<HTMLElement | null> }) {
  const id = useMemo(() => `ch-dialog-${Math.random().toString(36).slice(2)}`, []);
  if (navigation) return <Modal className="ch-dialog ch-manage" labelledBy={id} onClose={onClose} focus={focus}>
    {navigation}
    <section className={`ch-manage-page ${className}`}>
      <h2 id={id}>{title}</h2>
      {children}
    </section>
  </Modal>;
  return <Modal className={`ch-dialog ${wide ? "wide" : ""} ${className}`} labelledBy={id} onClose={onClose} focus={focus}>
    <h2 id={id}>{title}</h2>
    {children}
  </Modal>;
}

export function CreationPanel({ title, onClose, children }: { title: string; onClose(): void; children: ReactNode }) {
  const t = useT();
  return <aside className="ch-side ch-create-panel" aria-label={title}>
    <header><h2>{title}</h2>
      <button type="button" className="ch-icon-button" aria-label={t("chat.close")} onClick={onClose}><X size={20}/></button>
    </header>
    {children}
  </aside>;
}

/** Choose people through the unified workspace address book, honoring BP33 external Chat policy. */
export function PeopleField({ chosen, onChange, exclude = [], label, allowExternal = true }: {
  chosen: ChatPerson[]; onChange: (people: ChatPerson[]) => void; exclude?: string[]; label: string; allowExternal?: boolean;
}) {
  const t = useT();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [externalNotice, setExternalNotice] = useState("");
  const { results, loading, failed, more } = usePeopleSearch(query.trim() || undefined, {
    kinds: ["person", "group"], sources: allowExternal ? ["directory", "contact", "other", "external", "group"] : ["directory", "group"],
    exclude: [...exclude, ...chosen.map(entry => entry.id)],
  });
  const found: PickerEntry[] = [...chatSuggestions(results.filter(entry => entry.kind === "person"), allowExternal,
    chosen.flatMap(person => person.email ? [person.email] : [])), ...results.filter(entry => entry.kind === "group")];
  const [expanding, setExpanding] = useState(false);
  useEffect(() => setActive(0), [results]);

  const pick = (entry: PickerEntry) => {
    if (expanding) return;
    if (entry.kind === "group") {
      setExpanding(true);
      void callCapability<{ members: { userId: string; name: string }[] }>("organization.group.members.expanded", { id: entry.id })
        .then(({ members }) => {
          const skip = new Set([...exclude, ...chosen.map(person => person.id)]);
          onChange([...chosen, ...members.filter(m => !skip.has(m.userId)).map(m => ({ id: m.userId, name: m.name }))]);
          setQuery("");
        }, cause => setExternalNotice(errorText(cause))).finally(() => setExpanding(false));
      return;
    }
    const candidate = entry as ChatPickerEntry;
    if (!candidate.userId) {
      setExternalNotice(t("chat.inviteExternalFirst", { name: candidate.name, email: candidate.email ?? "" }));
      setQuery("");
      return;
    }
    setExternalNotice("");
    rememberPick(entry);
    const person: ChatPerson = {
      id: candidate.userId,
      name: candidate.name,
      ...(candidate.email ? { email: candidate.email } : {}),
      ...(candidate.picture ? { picture: candidate.picture } : {}),
      ...(candidate.external || candidate.guest ? { external: true } : {}),
    };
    onChange([...chosen, person]);
    setQuery("");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (composing(event)) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!found.length) return;
      event.preventDefault();
      setActive((current) => (current + (event.key === "ArrowDown" ? 1 : found.length - 1)) % found.length);
    } else if (event.key === "Enter" && found[active] && !event.nativeEvent.isComposing) {
      event.preventDefault();
      pick(found[active]);
    } else if (event.key === "Backspace" && !query && chosen.length) {
      onChange(chosen.slice(0, -1));
    }
  };

  return <div className="ch-people">
    <div className="ch-people-chosen">
      {chosen.map((person) => <span key={person.id} className="ch-chip person"><Avatar embedded={false} person={person} size={20}/>{person.name}{person.external && <External/>}
        <button type="button" aria-label={t("chat.removePerson", { name: person.name })} onClick={() => onChange(chosen.filter((entry) => entry.id !== person.id))}><X size={14}/></button></span>)}
      <input disabled={expanding} aria-label={label} placeholder={label} value={query} onChange={(event) => { setQuery(event.target.value); setExternalNotice(""); }} onKeyDown={onKeyDown} autoFocus/>
    </div>
    {externalNotice && <p className="ch-warning" role="status">{externalNotice}</p>}
    {query.trim() && <PeopleList
      id={listId}
      label={t("chat.people")}
      results={found}
      active={active}
      loading={loading} failed={failed} more={more}
      showSourceBadge={allowExternal}
      onPick={pick}
      onActive={setActive}
    />}
  </div>;
}

/** Starts a direct message with one person, or a group conversation with several (CHAT-001). */
export function NewConversationDialog({ me, onClose, onMade }: { me: string; onClose: () => void; onMade: (conversation: ConversationView) => void }) {
  const t = useT();
  const [people, setPeople] = useState<ChatPerson[]>([]);
  const [allowExternal, setAllowExternal] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void chatExternalPolicy().then((policy) => { if (live) setAllowExternal(policy.messaging !== "off"); });
    return () => { live = false; };
  }, []);
  const hasExternal = people.some((person) => person.external);
  async function start(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      onMade(await chatApi.create({
        kind: people.length === 1 ? "direct" : "group",
        people: people.map((person) => person.id),
        ...(people.length > 1 && hasExternal ? { allowsGuests: true } : {}),
      }));
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }
  return <Dialog title={t("chat.startConversation")} onClose={onClose}>
    <form onSubmit={start}>
      <PeopleField chosen={people} onChange={setPeople} exclude={[me]} allowExternal={allowExternal} label={t("chat.addPeopleField")}/>
      {hasExternal && <p className="ch-warning">{t("chat.addingGuests")}</p>}
      {error && <p className="ch-error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("chat.cancel")}</button>
        <button className="text-button" disabled={busy || !people.length}>{t("chat.start")}</button></div>
    </form>
  </Dialog>;
}

/**
 * Goes to a conversation by its name or its person's, or to one's own (BRG-011, BRG-012), with the recipient picker
 * every app shares: Me first, then people and conversations. Choosing a person opens the direct message with them,
 * starting it if there is none, as Google Chat's "Find people, spaces and apps" does.
 */
export function FindChatDialog({ onClose, onFound }: { onClose: () => void; onFound: (conversation: string) => void }) {
  const t = useT();
  const [error, setError] = useState("");
  // Opening a direct conversation may finish after cancellation or a more recent selection.
  const selection = useRef(0);
  useEffect(() => () => { selection.current++; }, []);
  function cancel() {
    selection.current++;
    onClose();
  }
  async function go(recipient: Recipient) {
    const request = ++selection.current;
    try {
      const id = await openRecipient(recipient);
      if (id && request === selection.current) onFound(id);
    } catch (failure) {
      if (request === selection.current) setError(errorText(failure));
    }
  }
  return <Dialog title={t("chat.find.title")} onClose={cancel} className="ch-find">
    <RecipientPicker label={t("chat.find.label")} placeholder={t("chat.find.label")} kinds={["me", "member", "conversation"]} onPick={(recipient) => void go(recipient)} autoFocus/>
    {error && <p className="ch-error" role="alert">{error}</p>}
    <div className="dialog-actions"><button type="button" className="text-button" onClick={cancel}>{t("chat.cancel")}</button></div>
  </Dialog>;
}

/** Makes a space: its name, what it is for, whether the organization's guests may be in it, chosen now (CHAT-062). */
export function NewSpaceDialog({ me, onClose, onMade }: { me: string; onClose: () => void; onMade: (conversation: ConversationView) => void }) {
  const t = useT();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [people, setPeople] = useState<ChatPerson[]>([]);
  const [allowsGuests, setAllowsGuests] = useState(false);
  const [externalSpacesAllowed, setExternalSpacesAllowed] = useState(false);
  const [discoverable, setDiscoverable] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void chatExternalPolicy().then((policy) => { if (live) setExternalSpacesAllowed(policy.spaces !== "off"); });
    return () => { live = false; };
  }, []);
  async function make(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      onMade(await chatApi.create({ kind: "space", name, description, people: people.map((person) => person.id), allowsGuests: allowsGuests && externalSpacesAllowed, discoverable: discoverable && !(allowsGuests && externalSpacesAllowed) }));
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }
  return <Dialog title={t("chat.createSpace")} onClose={onClose}>
    <form onSubmit={make}>
      <label className="ch-label">{t("chat.spaceName")}<input value={name} maxLength={128} onChange={(event) => setName(event.target.value)} required autoFocus/></label>
      <label className="ch-label">{t("chat.spaceDescription")}<input value={description} maxLength={150} onChange={(event) => setDescription(event.target.value)}/></label>
      <PeopleField chosen={people} onChange={setPeople} exclude={[me]} allowExternal={externalSpacesAllowed && allowsGuests} label={t("chat.addPeopleField")}/>
      <label className="ch-check"><input type="checkbox" checked={allowsGuests && externalSpacesAllowed} disabled={!externalSpacesAllowed} onChange={(event) => {
        const checked = event.target.checked;
        setAllowsGuests(checked);
        if (!checked) setPeople((previous) => previous.filter((person) => !person.external));
      }}/>
        <span><strong>{t("chat.allowGuests")}</strong><small>{externalSpacesAllowed ? t("chat.allowGuestsMeans") : t("chat.why.externalSpacesOff")}</small></span></label>
      <label className="ch-check"><input type="checkbox" checked={discoverable && !allowsGuests} disabled={allowsGuests} onChange={(event) => setDiscoverable(event.target.checked)}/>
        <span><strong>{t("chat.discoverable")}</strong><small>{allowsGuests ? t("chat.discoverableNoGuests") : t("chat.discoverableMeans")}</small></span></label>
      {error && <p className="ch-error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("chat.cancel")}</button>
        <button className="text-button" disabled={busy || !name.trim()}>{t("chat.create")}</button></div>
    </form>
  </Dialog>;
}

/** Adds people, with how much of what was written before they may read, within the organization's settings (CHAT-004). */
export function AddPeopleDialog({ conversation, me, onClose, onDone }: { conversation: ConversationView; me: string; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [people, setPeople] = useState<ChatPerson[]>([]);
  const guests = people.some((person) => person.external);
  const policy = guests ? conversation.history.guest : conversation.history.member;
  const [mode, setMode] = useState<HistoryMode>(policy.mode);
  const [count, setCount] = useState(policy.count);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (!policy.offers.includes(mode)) setMode(policy.mode); }, [policy, mode]);
  const blocked = guests && !conversation.may.addGuests.allowed ? conversation.may.addGuests : undefined;
  async function add(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      const history: HistoryGrant = mode === "last" ? { mode, count } : { mode };
      await chatApi.addMembers(conversation.id, people.map((person) => person.id), history);
      onDone();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }
  return <Dialog title={t("chat.addPeople")} onClose={onClose}>
    <form onSubmit={add}>
      <PeopleField chosen={people} onChange={setPeople} exclude={[me, ...conversation.people.map((person) => person.id)]} allowExternal={conversation.may.addGuests.allowed} label={t("chat.addPeopleField")}/>
      {guests && <p className="ch-warning">{t("chat.addingGuests")}</p>}
      {blocked && !blocked.allowed && <p className="ch-error" role="alert">{t(`chat.why.${blocked.why}`)}</p>}
      {conversation.lastActivityAt > conversation.createdAt && <fieldset className="ch-history">
        <legend>{t("chat.historyQuestion")}</legend>
        {(["none", "last", "all"] as const).filter((choice) => policy.offers.includes(choice)).map((choice) => <label key={choice} className="ch-radio">
          <input type="radio" name="history" checked={mode === choice} onChange={() => setMode(choice)}/>
          {choice === "last" ? <span>{t("chat.historyLastBefore")}
            <input type="number" aria-label={t("chat.historyCount")} min={1} max={policy.maxCount} value={count} onChange={(event) => setCount(Number(event.target.value))}/>
            {t("chat.historyLastAfter")}</span> : <span>{t(`chat.historyChoice.${choice}`)}</span>}
        </label>)}
        {policy.locked && <p className="ch-note">{t("chat.historyLocked")}</p>}
        {policy.offers.includes("last") && <p className="ch-note">{t("chat.historyMax", { count: policy.maxCount })}</p>}
      </fieldset>}
      {error && <p className="ch-error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("chat.cancel")}</button>
        <button className="text-button" disabled={busy || !people.length || Boolean(blocked)}>{t("chat.addButton")}</button></div>
    </form>
  </Dialog>;
}

/** The people of a conversation, their roles, and what a manager may change (CHAT-003). */
export function MemberSources({ sources }: { sources?: Member["sources"] }) {
  const t = useT();
  if (!sources) return null;
  return <span className="ch-member-sources">
    {sources.manual && <small>{t("chat.sources.direct")}</small>}
    {sources.groups.map((name, index) => <small key={index}>{t("chat.sources.group", { name })}</small>)}
    {sources.hidden && <small>{t("chat.sources.hidden")}</small>}
  </span>;
}

export function MembersDialog({ conversation, me, onClose, onChanged, onAgent }: { conversation: ConversationView; me: string; onClose: () => void; onChanged: () => void; onAgent?: () => void }) {
  const t = useT();
  const doneButton = useRef<HTMLButtonElement>(null);
  const [members, setMembers] = useState<Member[]>();
  const [successor, setSuccessor] = useState<Member>();
  const [error, setError] = useState("");
  const load = () => void chatApi.members(conversation.id).then(setMembers, (failure) => setError(errorText(failure)));
  useEffect(load, [conversation.id]);
  const act = async (work: () => Promise<unknown>) => {
    setError("");
    try { await work(); load(); onChanged(); } catch (failure) { setError(errorText(failure)); }
  };
  return <Dialog title={t("chat.members", { count: members?.length ?? conversation.memberCount })} onClose={onClose} wide className="ch-members-dialog" focus={doneButton}>
    {/* The space's agent is listed apart from the people, first, as the space's agent (AGH-203). */}
    {conversation.agent && <ul className="ch-members ch-agent-members" aria-label={t("chat.spaceAgent.member")}>
      <SpaceAgentMember agent={conversation.agent} onOpen={() => onAgent?.()}/>
    </ul>}
    <ul className="ch-members" aria-label={t("chat.people")}>
      {(members ?? []).map((member) => <li key={member.id}>
        <PersonName fitViewport defer id={member.id} entry={member} fallbackCard={personCardOf(member)} className="ch-member-person">
          <Avatar plain person={member} size={32}/>
          <span className="ch-member-name"><strong>{member.name}{member.id === me ? ` ${t("chat.youMark")}` : ""}</strong>{member.email && <small>{member.email}</small>}
            <MemberSources sources={member.sources}/>
          </span>
        </PersonName>
        {member.external && <External/>}
        {member.isOwner ? <span className="ch-chip">{t("chat.owner")}</span>
          : member.role === "manager" && <span className="ch-chip">{t("chat.manager")}</span>}
        {conversation.may.manageRoles.allowed && member.id !== me && !member.external && <button type="button" className="text-button"
          onClick={() => void act(() => chatApi.setRole(conversation.id, member.id, member.role === "manager" ? "member" : "manager"))}>
          {member.role === "manager" ? t("chat.removeManager") : t("chat.makeManager")}</button>}
        {conversation.may.manageRoles.allowed && member.id !== me && !member.external && <Button variant="text" size="sm"
          onClick={() => setSuccessor(member)}>{t("chat.transferOwner")}</Button>}
        {conversation.may.removeMembers.allowed && member.id !== me && !member.isOwner &&
          (member.role !== "manager" || conversation.may.manageRoles.allowed) && <button type="button" className="text-button"
          onClick={() => void act(() => chatApi.removeMember(conversation.id, member.id))}>{t("chat.removeFromSpace")}</button>}
      </li>)}
    </ul>
    {successor && conversation.may.manageRoles.allowed && <div>
      <p role="status">{t("chat.confirmOwner", { name: successor.name })}</p>
      <div className="dialog-actions">
        <Button variant="text" onClick={() => setSuccessor(undefined)}>{t("chat.cancel")}</Button>
        <Button variant="filled" onClick={() => {
          setSuccessor(undefined);
          void act(() => chatApi.setRole(conversation.id, successor.id, "owner"));
        }}>{t("chat.transferOwner")}</Button>
      </div>
    </div>}
    {error && <p className="ch-error" role="alert">{error}</p>}
    <div className="dialog-actions"><button ref={doneButton} type="button" className="text-button" onClick={onClose}>{t("chat.done")}</button></div>
  </Dialog>;
}

export function ConversationCoverDialog({
  navigation,
  conversation,
  onClose,
  onUpdated,
}: {
  conversation: ConversationView;
  onClose: () => void;
  navigation: ReactNode;
  onUpdated: (next: ConversationView) => void;
}) {
  const t = useT();
  return <Dialog navigation={navigation} title={t("chat.cover.dialogTitle")} onClose={onClose}>
    <ConversationCoverEditor conversation={conversation} onUpdated={onUpdated}/>
    <div className="dialog-actions"><button type="button" className="ch-cover-done" onClick={onClose}>{t("chat.done")}</button></div>
  </Dialog>;
}

/** A space's name, description and settings, for its managers; what a person may not change says why (CAT-31). */
export function SpaceSettingsDialog({ navigation, conversation, onClose, onChanged, onForwardRules }: {
  navigation: ReactNode; conversation: ConversationView; onClose(): void; onChanged(): void; onForwardRules(): void;
}) {
  const t = useT();
  const [name, setName] = useState(conversation.name);
  const [description, setDescription] = useState(conversation.description ?? "");
  const [membersMayAdd, setMembersMayAdd] = useState(conversation.settings.membersMayAdd);
  const [everyone, setEveryone] = useState(conversation.settings.everyone);
  const [agentMessageAnswers, setAgentMessageAnswers] = useState<boolean>();
  const [knowledgeTopics, setKnowledgeTopics] = useState<boolean>();
  const [discoverable, setDiscoverable] = useState(conversation.discoverable);
  const [joinApproval, setJoinApproval] = useState(Boolean(conversation.settings.joinApproval));
  const [historyEnabled, setHistoryEnabled] = useState(conversation.historyEnabled);
  const [error, setError] = useState("");
  const rename = conversation.may.rename;
  const settings = conversation.may.changeSettings;
  const toggleHistory = conversation.may.toggleHistory;
  async function save(event: FormEvent) {
    event.preventDefault();
    try {
      if (rename.allowed || settings.allowed) {
        await chatApi.update({
          conversation: conversation.id, ...(rename.allowed && name !== conversation.name ? { name } : {}),
          ...(settings.allowed ? { description, settings: { membersMayAdd, everyone, joinApproval: discoverable ? joinApproval : false, ...(agentMessageAnswers !== undefined && { agentMessageAnswers }), ...(knowledgeTopics !== undefined && { knowledgeTopics }) }, discoverable } : {}),
        });
      }
      if (toggleHistory.allowed && historyEnabled !== conversation.historyEnabled) {
        await chatApi.setHistory(conversation.id, historyEnabled);
      }
      onChanged();
      onClose();
    } catch (failure) {
      setError(errorText(failure));
    }
  }
  return <Dialog navigation={navigation} title={t("chat.spaceSettings")} onClose={onClose}>
    <button type="button" className="text-button" onClick={onForwardRules}>{t("chat.rules.title")}</button>
    <form onSubmit={save}>
      <label className="ch-label">{t("chat.spaceName")}<input value={name} maxLength={128} disabled={!rename.allowed} onChange={(event) => setName(event.target.value)}/></label>
      {!rename.allowed && <p className="ch-note">{t(`chat.why.${rename.why}`)}</p>}
      <label className="ch-label">{t("chat.spaceDescription")}<input value={description} maxLength={150} disabled={!settings.allowed} onChange={(event) => setDescription(event.target.value)}/></label>
      <label className="ch-check"><input type="checkbox" checked={membersMayAdd} disabled={!settings.allowed} onChange={(event) => setMembersMayAdd(event.target.checked)}/><span>{t("chat.membersMayAdd")}</span></label>
      <label className="ch-check"><input type="checkbox" checked={everyone === "members"} disabled={!settings.allowed} onChange={(event) => setEveryone(event.target.checked ? "members" : "managers")}/><span>{t("chat.membersMentionAll")}</span></label>
      <label className="ch-check"><input type="checkbox" checked={agentMessageAnswers ?? conversation.settings.agentMessageAnswers === true} disabled={!settings.allowed} onChange={event => setAgentMessageAnswers(event.target.checked)}/><span>{t("chat.spaceQuestion.allowMessages")}</span></label>
      {!conversation.allowsGuests && !conversation.encrypted && <label className="ch-check"><input type="checkbox" checked={knowledgeTopics ?? conversation.settings.knowledgeTopics === true} disabled={!settings.allowed} onChange={event => setKnowledgeTopics(event.target.checked)}/><span>{t("chat.spaceQuestion.extractTopics")}</span></label>}
      <label className="ch-check"><input type="checkbox" checked={discoverable} disabled={!settings.allowed || conversation.allowsGuests} onChange={(event) => setDiscoverable(event.target.checked)}/>
        <span><strong>{t("chat.discoverable")}</strong><small>{conversation.allowsGuests ? t("chat.discoverableNoGuests") : t("chat.discoverableMeans")}</small></span></label>
      {discoverable && !conversation.allowsGuests && <label className="ch-check"><input type="checkbox" checked={joinApproval} disabled={!settings.allowed} onChange={(event) => setJoinApproval(event.target.checked)}/>
        <span><strong>{t("chat.joinApproval")}</strong><small>{t("chat.joinApprovalMeans")}</small></span></label>}
      <label className="ch-check"><input type="checkbox" checked={historyEnabled} disabled={!toggleHistory.allowed} onChange={(event) => setHistoryEnabled(event.target.checked)}/>
        <span><strong>{t("chat.history.setting")}</strong><small>{!toggleHistory.allowed ? t(`chat.why.${toggleHistory.why}`) : t("chat.history.settingMeans")}</small></span></label>
      {!settings.allowed && <p className="ch-note">{t(`chat.why.${settings.why}`)}</p>}
      {error && <p className="ch-error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("chat.cancel")}</button>
        <button className="text-button" disabled={!rename.allowed && !settings.allowed && !toggleHistory.allowed}>{t("chat.save")}</button></div>
    </form>
  </Dialog>;
}

/**
 * Before files are sent: who in the conversation cannot open them, a warning where people from outside are here, and
 * the offer to share through Drive, with the conversation so that access follows its membership, or with those people
 * (CHAT-041, CAT-32). The dialog is the platform's (OD3, decision 0093); Chat says who is asked about and shares.
 */
export function ConversationFileAccess({ conversation, files, onClose, onSend }: { conversation: ConversationView; files: string[]; onClose: () => void; onSend: () => Promise<void> }) {
  const t = useT();
  const key = files.join();
  const check = useMemo(() => async (): Promise<FileAccessCheck> => fileAccessOf(await chatApi.checkFiles(conversation.id, files)), [conversation.id, key]);
  return <FileAccessDialog check={check}
    targets={[{ id: "conversation", label: t("chat.shareWithConversation") }, { id: "members", label: t("chat.shareWithPeople") }]}
    share={async ({ target, role, check: found }) => {
      const sharing = found.files.filter((entry) => entry.canShare && entry.cannotOpen.length).map((entry) => entry.file.id);
      if (sharing.length) await chatApi.grantFiles(conversation.id, sharing, target as "conversation" | "members", role);
    }}
    title={(found) => found?.external ? t("chat.externalWarningTitle") : t("chat.shareFilesTitle")}
    texts={{
      external: t("chat.externalWarning"), dontShare: t("chat.dontShare"), role: t("chat.accessRole"), cannotShareAny: t("chat.cannotShare"),
      roles: { viewer: t("chat.role.viewer"), commenter: t("chat.role.commenter"), editor: t("chat.role.editor") },
      describe: (entry) => t("chat.cannotOpenFile", { count: entry.cannotOpen.length, name: entry.file.name ?? "", people: entry.cannotOpen.map((person) => person.name ?? person.id).join(", ") }),
    }}
    shareLabel={t("chat.shareAndSend")} proceedLabel={t("chat.sendAnyway")}
    {...(conversation.external ? { note: <p className="ch-note">{t("chat.guestPolicy")}</p> } : {})}
    onDone={() => onSend()} onCancel={onClose}/>;
}

/** Chat's check of a conversation's members, as the platform's dialog reads who cannot open what. */
export const fileAccessOf = (check: FileCheck): FileAccessCheck => ({
  ...(check.external ? { external: true } : {}),
  files: check.files.map((entry) => ({
    file: { id: entry.file.id, ...(entry.file.name ? { name: entry.file.name } : {}), ...(entry.file.kind ? { kind: entry.file.kind } : {}) },
    cannotOpen: entry.cannotOpen.map((person) => ({ kind: "user" as const, id: person.id, name: person.name })),
    canShare: entry.canShare,
    ...(entry.grantable ? { grantable: entry.grantable } : {}),
  })),
});

/** Makes a group conversation a space, with a name (CHAT-001). */
export function MakeSpaceDialog({ conversation, onClose, onDone }: { conversation: ConversationView; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  async function make(event: FormEvent) {
    event.preventDefault();
    try { await chatApi.update({ conversation: conversation.id, space: true, name }); onDone(); onClose(); } catch (failure) { setError(errorText(failure)); }
  }
  return <Dialog title={t("chat.makeSpace")} onClose={onClose}>
    <form onSubmit={make}>
      <p>{t("chat.makeSpaceText")}</p>
      <label className="ch-label">{t("chat.spaceName")}<input value={name} maxLength={128} onChange={(event) => setName(event.target.value)} required autoFocus/></label>
      {error && <p className="ch-error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("chat.cancel")}</button>
        <button className="text-button" disabled={!name.trim()}>{t("chat.makeSpace")}</button></div>
    </form>
  </Dialog>;
}

/** Formats an ephemeral duration in seconds into a concise localized unit string. */
export function formatEphemeralDuration(seconds: number, t: ReturnType<typeof useT>): string {
  const safe = Math.max(0, Math.round(seconds));
  if (safe >= 86_400 && safe % 86_400 === 0) return t("chat.ephemeral.unitDays", { count: safe / 86_400 });
  if (safe >= 3600 && safe % 3600 === 0) return t("chat.ephemeral.unitHours", { count: safe / 3600 });
  if (safe >= 60 && safe % 60 === 0) return t("chat.ephemeral.unitMinutes", { count: safe / 60 });
  return t("chat.ephemeral.unitSeconds", { count: safe });
}

/** Starts a distinct 1:1 ephemeral plain-text conversation alongside any ordinary DM (CHAT-158). */
export function NewEphemeralDialog({ me, policy, initialPerson, onClose, onMade }: {
  me: string; policy: EphemeralPolicy; initialPerson?: ChatPerson; onClose: () => void; onMade: (conversation: ConversationView) => void;
}) {
  const t = useT();
  const [people, setPeople] = useState<ChatPerson[]>(() => initialPerson ? [initialPerson] : []);
  const [readSeconds, setReadSeconds] = useState(policy.defaultReadSeconds);
  const [unreadSeconds, setUnreadSeconds] = useState(policy.defaultUnreadSeconds);
  const [allowExternal, setAllowExternal] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void chatExternalPolicy().then((ext) => { if (live) setAllowExternal(ext.messaging !== "off"); });
    return () => { live = false; };
  }, []);
  async function start(event: FormEvent) {
    event.preventDefault();
    const target = people[0];
    if (!target) return;
    setBusy(true);
    setError("");
    try {
      onMade(await chatApi.createEphemeral({
        person: target.id,
        readSeconds: Math.round(Number(readSeconds)),
        unreadSeconds: Math.round(Number(unreadSeconds)),
      }));
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }
  return <Dialog title={t("chat.ephemeral.dialogTitle")} onClose={onClose}>
    <form onSubmit={start}>
      <p className="ch-note">{t("chat.ephemeral.dialogLead")}</p>
      <PeopleField
        chosen={people}
        onChange={(next) => setPeople(next.slice(-1))}
        exclude={[me]}
        allowExternal={allowExternal}
        label={t("chat.ephemeral.personLabel")}
      />
      <label className="ch-label">
        {t("chat.ephemeral.readTimerLabel")}
        <input
          type="number"
          min={policy.minReadSeconds}
          max={policy.maxReadSeconds}
          step={1}
          value={readSeconds}
          onChange={(event) => setReadSeconds(Number(event.target.value))}
          required
        />
        <small className="ch-note">{t("chat.ephemeral.rangeHint", {
          min: formatEphemeralDuration(policy.minReadSeconds, t),
          max: formatEphemeralDuration(policy.maxReadSeconds, t),
          current: formatEphemeralDuration(readSeconds, t),
        })}</small>
      </label>
      <label className="ch-label">
        {t("chat.ephemeral.unreadLifetimeLabel")}
        <input
          type="number"
          min={policy.minUnreadSeconds}
          max={policy.maxUnreadSeconds}
          step={1}
          value={unreadSeconds}
          onChange={(event) => setUnreadSeconds(Number(event.target.value))}
          required
        />
        <small className="ch-note">{t("chat.ephemeral.rangeHint", {
          min: formatEphemeralDuration(policy.minUnreadSeconds, t),
          max: formatEphemeralDuration(policy.maxUnreadSeconds, t),
          current: formatEphemeralDuration(unreadSeconds, t),
        })}</small>
      </label>
      <p className="ch-note">{t("chat.ephemeral.bannerEndRights")} {t("chat.ephemeral.bannerLimits")}</p>
      {error && <p className="ch-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("chat.cancel")}</button>
        <button className="text-button" disabled={busy || people.length !== 1}>{t("chat.start")}</button>
      </div>
    </form>
  </Dialog>;
}

/** Updates an ephemeral conversation's timers for future sends only; initiator only (CHAT-158). */
export function EphemeralTimerDialog({ conversation, policy, onClose, onSaved }: {
  conversation: ConversationView; policy: EphemeralPolicy; onClose: () => void; onSaved: (updated: ConversationView) => void;
}) {
  const t = useT();
  const [readSeconds, setReadSeconds] = useState(conversation.ephemeral?.readSeconds ?? policy.defaultReadSeconds);
  const [unreadSeconds, setUnreadSeconds] = useState(conversation.ephemeral?.unreadSeconds ?? policy.defaultUnreadSeconds);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const updated = await chatApi.setEphemeralTimer(conversation.id, Math.round(Number(readSeconds)), Math.round(Number(unreadSeconds)));
      onSaved(updated);
      onClose();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }
  return <Dialog title={t("chat.ephemeral.timersTitle")} onClose={onClose}>
    <form onSubmit={save}>
      <p className="ch-note">{t("chat.ephemeral.timersNote")}</p>
      <label className="ch-label">
        {t("chat.ephemeral.readTimerLabel")}
        <input
          type="number"
          min={policy.minReadSeconds}
          max={policy.maxReadSeconds}
          step={1}
          value={readSeconds}
          onChange={(event) => setReadSeconds(Number(event.target.value))}
          required
        />
        <small className="ch-note">{t("chat.ephemeral.rangeHint", {
          min: formatEphemeralDuration(policy.minReadSeconds, t),
          max: formatEphemeralDuration(policy.maxReadSeconds, t),
          current: formatEphemeralDuration(readSeconds, t),
        })}</small>
      </label>
      <label className="ch-label">
        {t("chat.ephemeral.unreadLifetimeLabel")}
        <input
          type="number"
          min={policy.minUnreadSeconds}
          max={policy.maxUnreadSeconds}
          step={1}
          value={unreadSeconds}
          onChange={(event) => setUnreadSeconds(Number(event.target.value))}
          required
        />
        <small className="ch-note">{t("chat.ephemeral.rangeHint", {
          min: formatEphemeralDuration(policy.minUnreadSeconds, t),
          max: formatEphemeralDuration(policy.maxUnreadSeconds, t),
          current: formatEphemeralDuration(unreadSeconds, t),
        })}</small>
      </label>
      {error && <p className="ch-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("chat.cancel")}</button>
        <button className="text-button" disabled={busy}>{t("chat.save")}</button>
      </div>
    </form>
  </Dialog>;
}

/** Creates or renames a personal custom Chat sidebar section, optionally moving a conversation into it immediately. */
export function SectionDialog({
  section,
  assignConversation,
  onClose,
  onSaved,
}: {
  section?: ChatSectionView;
  assignConversation?: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [name, setName] = useState(section?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [createdId, setCreatedId] = useState<string>();
  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    setError("");
    try {
      if (section) {
        await chatApi.updateSection(section.id, { name: trimmed });
      } else {
        const targetId = createdId ?? (await chatApi.createSection(trimmed)).id;
        if (!createdId) setCreatedId(targetId);
        if (assignConversation) {
          await chatApi.assignSection(assignConversation, targetId);
        }
      }
      onSaved();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }
  return <Dialog title={t(section ? "chat.sections.renameTitle" : "chat.sections.createTitle")} onClose={onClose}>
    <form className="ch-form" onSubmit={(event) => void submit(event)}>
      <label className="ch-label">
        {t("chat.sections.nameLabel")}
        <input
          value={name}
          maxLength={CHAT_SECTION_MAX_NAME}
          placeholder={t("chat.sections.namePlaceholder")}
          onChange={(event) => setName(event.target.value)}
          autoFocus
          required
        />
      </label>
      {error && <p className="ch-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("chat.cancel")}</button>
        <button className="text-button" disabled={busy || !name.trim()}>{t(section ? "chat.save" : "chat.sections.createAction")}</button>
      </div>
    </form>
  </Dialog>;
}

/** A question before something that cannot be taken back. */
export function ConfirmDialog({ title, text, action, onClose, onConfirm }: { title: string; text: string; action: string; onClose: () => void; onConfirm: () => Promise<void> }) {
  const t = useT();
  const [error, setError] = useState("");
  return <Dialog title={title} onClose={onClose}>
    <p>{text}</p>
    {error && <p className="ch-error" role="alert">{error}</p>}
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("chat.cancel")}</button>
      <button type="button" className="text-button" onClick={() => void onConfirm().then(onClose, (failure) => setError(errorText(failure)))}>{action}</button></div>
  </Dialog>;
}
