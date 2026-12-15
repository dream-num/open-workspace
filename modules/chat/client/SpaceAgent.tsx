import { spaceAgentDutiesBuilt, type ConversationAgent, type ConversationView, type FaqEntry } from "@open-workspace/chat-contracts";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { appById } from "@open-workspace/client-core/apps";
import { AgentAvatar } from "@open-workspace/client-core/AgentAvatar";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDate, type WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { BookOpen, Building, ChevronDown, Contact, FileText, Lock, MessageSquareText, SlidersHorizontal, Users, X } from "@open-workspace/client-core/ui/icons";
import { firstFace, type AgentFace } from "@open-workspace/core/agent-face";
import { PLACE_MEMORY_TEXT_MAX, type PlaceMemoryCategory, type PlaceMemoryEntry } from "@open-workspace/core/place-memory";
import { SPACE_AGENT_SOURCES_MAX, spaceAgentDuties, spaceSourceTypes, type SpaceAgentActRule, type SpaceAgentActView, type SpaceAgentContact, type SpaceAgentDuty, type SpaceAgentView } from "@open-workspace/core/space-agent";
import { ROLE_INSTRUCTIONS_LIMIT } from "@open-workspace/core/skills";
import { Suspense, useEffect, useId, useState, type ReactNode } from "react";
import { chatApi, type SpaceAgentRead } from "./api";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { ConfirmDialog, Dialog } from "./Dialogs";
import { DigestSection } from "./Digest";
import { StandupSection } from "./SpaceStandup";
import { agentPortrait, Avatar } from "./Message";
import { SpaceGovernance } from "./SpaceGovernance";

/*
 * A space's agent as its members see it (CA1; AGH-200 to AGH-204). Google Chat has no agent of this kind, so what is
 * drawn here is made of what Chat measured already (docs/ui/chat.md, "A space's agent"): the "AI" mark is the "App"
 * label of Google Chat's app senders, the header's entry follows the member count of the space's header, the agent's
 * row in the member list is a member's row, and the notices are the timeline's notices of membership.
 *
 * Everyone reads which agent it is, whose, its mode and duties, and the names of the sources they may open. A manager
 * who may appoint, appoints, changes and stops it here; anyone else is shown why they cannot.
 */

/** The "AI" mark beside an agent's name wherever it is shown (AGH-203, WSA-031). */
export function AgentMark() {
  const t = useT();
  return <span className="ch-app-label ch-agent-mark" title={t("chat.spaceAgent.markMeans")}>{t("chat.spaceAgent.mark")}</span>;
}

/** Whose agent it is, in words: "Ada Lovelace's agent", or the organization's. */
export function useWhose() {
  const t = useT();
  return (agent: Pick<ConversationAgent, "kind" | "of">) => {
    if (agent.kind === "space") return t("chat.spaceAgent.dedicated");
    return agent.of ? t("chat.spaceAgent.of", { person: agent.of.name }) : t("chat.spaceAgent.organization");
  };
}

/** The agent in the space's header, beside the member count: its face, name, the mark and its mode. */
export function SpaceAgentEntry({ agent, onOpen }: { agent: ConversationAgent; onOpen(): void }) {
  const t = useT();
  const whose = useWhose();
  const mode = t(`chat.spaceAgent.mode.${agent.mode}`);
  return <button type="button" className="ch-space-agent" data-mode={agent.mode} onClick={onOpen}
    aria-label={t("chat.spaceAgent.open", { name: agent.name, whose: whose(agent), mode })} title={`${agent.name} · ${whose(agent)} · ${mode}`}>
    <Avatar person={{ id: agent.id, name: agent.name, kind: "app", ...agentPortrait(agent) }} size={20}/>
    <span className="ch-space-agent-name">{agent.name}</span><AgentMark/>
    <span className="ch-space-agent-mode">{mode}</span>
  </button>;
}

/** The agent's row at the top of the member list: it is listed apart from the people, as the space's agent. */
export function SpaceAgentMember({ agent, onOpen }: { agent: ConversationAgent; onOpen(): void }) {
  const t = useT();
  const whose = useWhose();
  return <li className="ch-agent-member">
    <Avatar person={{ id: agent.id, name: agent.name, kind: "app", ...agentPortrait(agent) }} size={32}/>
    <span className="ch-member-name"><strong>{agent.name} <AgentMark/></strong><small>{whose(agent)} · {t(`chat.spaceAgent.mode.${agent.mode}`)}</small></span>
    <button type="button" className="text-button" onClick={onOpen}>{t("chat.spaceAgent.about")}</button>
  </li>;
}

type Source = { type: string; id: string; name?: string; restricted?: true; unreadableBy?: number };
/** A Drive folder or file named as a source, by its resource type. */
const sourceType = (file: WorkspaceFile) => file.kind === "folder" ? spaceSourceTypes[0] : spaceSourceTypes[1];

function AgentOptions({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return <details className="ch-agent-options">
    <summary>{icon}<span>{title}</span><ChevronDown size={18} aria-hidden/></summary>
    <div>{children}</div>
  </details>;
}

/**
 * "Agent for this space": about the agent for everyone, and for a manager who may, appointing it, its mode, duties,
 * tone and sources, and stopping it. What cannot be done says why (CAT-31); duties no package built yet are shown
 * disabled, never as if they did something.
 */
export function SpaceAgentDialog({ conversation, catalog, onClose, onChanged }: { conversation: ConversationView; catalog: WorkspaceFile[]; onClose(): void; onChanged(): void }) {
  const t = useT();
  const locale = useLocale();
  const whose = useWhose();
  const hintId = useId();
  const [read, setRead] = useState<SpaceAgentRead>();
  const [error, setError] = useState("");
  const [choice, setChoice] = useState<string>();
  const [duties, setDuties] = useState<SpaceAgentDuty[]>([]);
  const [displayName, setDisplayName] = useState<string>();
  const [face, setFace] = useState<AgentFace>();
  const [tone, setTone] = useState("");
  const [skillId, setSkillId] = useState("");
  const [instructions, setInstructions] = useState("");
  const [sources, setSources] = useState<Source[]>([]);
  const [picking, setPicking] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [contacts, setContacts] = useState<SpaceAgentContact[]>([]);
  const [rules, setRules] = useState<string[]>([]);
  const [welcomeIntro, setWelcomeIntro] = useState("");
  const [welcomeStart, setWelcomeStart] = useState("");
  const [actChanges, setActChanges] = useState<Record<string, SpaceAgentActRule["ruling"]>>({});
  const [faqs, setFaqs] = useState<FaqEntry[]>([]);
  const [memories, setMemories] = useState<PlaceMemoryEntry[]>([]);
  const [memoryCategory, setMemoryCategory] = useState<PlaceMemoryCategory>("rule");
  const [memoryDraft, setMemoryDraft] = useState("");
  const [editingMemory, setEditingMemory] = useState<{ id: string; text: string; category: PlaceMemoryCategory; version: number }>();
  // The frequent question a manager is editing, with its words as they type them (AGH-214).
  const [editing, setEditing] = useState<{ id: string; question: string; answer: string }>();
  const [busy, setBusy] = useState(false);
  // The switch shows what was asked at once, and goes back if the server refuses it.
  const [mode, setMode] = useState<SpaceAgentView["mode"]>();
  const may = conversation.may.appointAgent;
  const spaceMemoryCategories: readonly PlaceMemoryCategory[] = ["rule", "open_item", "decision", "faq", "contact", "note"];
  const load = () => void chatApi.spaceAgent(conversation.id).then((found) => {
    setRead(found);
    const agent = found.agent;
    setDisplayName(undefined);
    setFace(undefined);
    setDuties(agent?.duties ?? []);
    setTone(agent?.tone ?? "");
    setSkillId(agent?.skillId ?? "");
    setInstructions(agent?.instructions ?? "");
    setSources(agent?.sources ?? []);
    setContacts(agent?.contacts ?? []);
    setRules(agent?.rules ?? []);
    setWelcomeIntro(agent?.welcome?.intro ?? "");
    setWelcomeStart(agent?.welcome?.startHere ?? "");
    setActChanges({});
    if (agent) void chatApi.faqs(conversation.id).then((found) => setFaqs(found.entries), () => setFaqs([]));
    void chatApi.spaceMemories(conversation.id).then((found) => setMemories(found.entries), () => setMemories([]));
    setMode(undefined);
    setChoice((current) => current ?? (found.offers?.space?.id ?? (found.offers?.own ? "" : found.offers?.organization[0]?.id)));
  }, (failure) => setError(errorText(failure)));
  useEffect(load, [conversation.id, conversation.agent?.mode, conversation.agent?.id]);
  async function act(work: () => Promise<unknown>, close = false) {
    setError("");
    setBusy(true);
    try { await work(); onChanged(); if (close) onClose(); else load(); return true; }
    catch (failure) { setError(errorText(failure)); return false; }
    finally { setBusy(false); }
  }
  const agent: SpaceAgentView | undefined = read?.agent;
  const manages = may.allowed;
  const actRulesList: SpaceAgentActRule[] = Object.entries(actChanges).map(([capability, ruling]) => ({ capability, ruling }));
  const dedicated = agent ? (agent.agent.kind === "space" ? agent.agent : undefined)
    : choice && choice === read?.offers?.space?.id ? read.offers.space : undefined;
  const IdentityFields = appById("copilot")?.AgentIdentityFields;
  const settings = {
    ...(dedicated && displayName !== undefined && { displayName: displayName.trim() }),
    ...(dedicated && face && { face }),
    duties, tone, skill: skillId, instructions, sources: sources.map(({ type, id }) => ({ type, id })),
    contacts: contacts.filter((entry) => entry.topic.trim() && entry.person),
    rules: rules.map((r) => r.trim()).filter(Boolean),
    welcome: { ...(welcomeIntro.trim() ? { intro: welcomeIntro.trim() } : {}), ...(welcomeStart.trim() ? { startHere: welcomeStart.trim() } : {}) },
    ...(actRulesList.length ? { actRules: actRulesList } : {}),
  };
  const actLabel = (capability: string) => {
    const key = `chat.spaceAgent.act.${capability.replace(/\./g, "_")}`;
    return t(key);
  };
  const shownActNames = new Set([
    "agent.welcome", "message.pin", "message.unpin", "agent.decision", "join.admit", "member.remove", "conversation.update",
  ].map((name) => "chat." + name));
  const shownActs: SpaceAgentActView[] = (agent?.acts ?? []).filter((entry) => shownActNames.has(entry.capability));
  const rulesSection = <section className="ch-agent-rules" aria-label={t("chat.spaceAgent.rules")}>
    <p className="ch-note">{t("chat.spaceAgent.rulesMeans")}</p>
    {rules.map((rule, index) => <div key={index} className="ch-agent-rule-row">
      <input aria-label={t("chat.spaceAgent.ruleItem", { index: index + 1 })} placeholder={t("chat.spaceAgent.rulePlaceholder")} value={rule} maxLength={500} disabled={!manages || busy}
        onChange={(event) => setRules(rules.map((each, at) => at === index ? event.target.value : each))}/>
      {manages && <button type="button" className="ch-icon-button" disabled={busy} aria-label={t("chat.spaceAgent.removeRule", { index: index + 1 })}
        onClick={() => setRules(rules.filter((_each, at) => at !== index))}><X size={16}/></button>}
    </div>)}
    {manages && <button type="button" className="text-button" disabled={busy} onClick={() => setRules([...rules, ""])}>{t("chat.spaceAgent.addRule")}</button>}
    {(manages || welcomeIntro || welcomeStart) && <div className="ch-agent-welcome-fields">
      <label className="ch-label">{t("chat.spaceAgent.welcomeIntro")}
        <input value={welcomeIntro} maxLength={500} disabled={!manages || busy} placeholder={t("chat.spaceAgent.welcomeIntroPlaceholder")}
          onChange={(event) => setWelcomeIntro(event.target.value)}/></label>
      <label className="ch-label">{t("chat.spaceAgent.welcomeStart")}
        <textarea value={welcomeStart} maxLength={1000} rows={2} disabled={!manages || busy} placeholder={t("chat.spaceAgent.welcomeStartPlaceholder")}
          onChange={(event) => setWelcomeStart(event.target.value)}/></label>
    </div>}
  </section>;
  const actRulesSection = agent && shownActs.length > 0 && <section className="ch-agent-act-rules" aria-label={t("chat.spaceAgent.actRules")}>
    <h3>{t("chat.spaceAgent.actRules")}</h3>
    <p className="ch-note">{t("chat.spaceAgent.actRulesMeans")}</p>
    <ul className="ch-act-rule-list">{shownActs.map((entry) => {
      const current = actChanges[entry.capability] ?? entry.ruling;
      const lockedNever = entry.most === "never";
      return <li key={entry.capability} className="ch-act-rule-row">
        <span><strong>{actLabel(entry.capability)}</strong>{lockedNever && <small>{t(agent?.agent.kind === "space" && entry.capability === "chat.agent.decision" ? "chat.spaceAgent.noPersonalDrive" : "chat.spaceAgent.actNeverLocked")}</small>}</span>
        <SelectControl aria-label={actLabel(entry.capability)} value={current} disabled={!manages || busy || lockedNever}
          onChange={(event) => setActChanges({ ...actChanges, [entry.capability]: event.target.value as SpaceAgentActRule["ruling"] })}>
          {entry.most === "free" && <option value="free">{t("chat.spaceAgent.ruling.free")}</option>}
          {(entry.most === "free" || entry.most === "ask") && <option value="ask">{t("chat.spaceAgent.ruling.ask")}</option>}
          <option value="never">{t("chat.spaceAgent.ruling.never")}</option>
        </SelectControl>
      </li>;
    })}</ul>
  </section>;
  const members = conversation.people.filter((person) => !person.external);
  const contactList = <section className="ch-agent-contacts" aria-label={t("chat.spaceAgent.contacts")}>
    <h3>{t("chat.spaceAgent.contacts")}</h3>
    <p className="ch-note">{t("chat.spaceAgent.contactsMeans")}</p>
    {contacts.map((entry, index) => <div key={index} className="ch-agent-contact">
      <input aria-label={t("chat.spaceAgent.topic")} placeholder={t("chat.spaceAgent.topic")} value={entry.topic} maxLength={100} disabled={!manages || busy}
        onChange={(event) => setContacts(contacts.map((each, at) => at === index ? { ...each, topic: event.target.value } : each))}/>
      <SelectControl aria-label={t("chat.spaceAgent.person")} value={entry.person} disabled={!manages || busy}
        onChange={(event) => setContacts(contacts.map((each, at) => at === index ? { ...each, person: event.target.value } : each))}>
        <option value="">{t("chat.spaceAgent.person")}</option>
        {members.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
      </SelectControl>
      {manages && <button type="button" className="ch-icon-button" disabled={busy} aria-label={t("chat.spaceAgent.removeContact", { topic: entry.topic })}
        onClick={() => setContacts(contacts.filter((_each, at) => at !== index))}><X size={16}/></button>}
    </div>)}
    {manages && <button type="button" className="text-button" disabled={busy} onClick={() => setContacts([...contacts, { topic: "", person: "" }])}>{t("chat.spaceAgent.addContact")}</button>}
  </section>;
  const faqList = <section className="ch-agent-faq" aria-label={t("chat.faq.title")}>
    <h3>{t("chat.faq.title")}</h3>
    {faqs.length ? <ul>{faqs.map((entry) => editing?.id === entry.id ? <li key={entry.id} data-state={entry.state} className="ch-agent-faq-edit">
      <label className="ch-label">{t("chat.faq.question")}<input value={editing.question} maxLength={1000} disabled={busy}
        onChange={(event) => setEditing({ ...editing, question: event.target.value })}/></label>
      <label className="ch-label">{t("chat.faq.answer")}<textarea value={editing.answer} maxLength={4000} rows={3} disabled={busy}
        onChange={(event) => setEditing({ ...editing, answer: event.target.value })}/></label>
      <div className="dialog-actions">
        <button type="button" className="text-button" disabled={busy} onClick={() => setEditing(undefined)}>{t("chat.faq.cancel")}</button>
        <button type="button" className="text-button" disabled={busy || !editing.question.trim() || !editing.answer.trim()}
          onClick={() => void act(() => chatApi.changeFaq(conversation.id, entry.id, entry.version, "edit", { question: editing.question.trim(), answer: editing.answer.trim() })).then((done) => { if (done) setEditing(undefined); })}>{t("chat.faq.save")}</button>
      </div>
    </li> : <li key={entry.id} data-state={entry.state}>
      <span><strong>{entry.question}</strong><small>{entry.answer}</small>{entry.state === "proposed" && <small className="ch-chip">{t("chat.faq.proposed")}</small>}</span>
      {manages && <button type="button" className="text-button" disabled={busy}
        onClick={() => setEditing({ id: entry.id, question: entry.question, answer: entry.answer })}>{t("chat.faq.edit")}</button>}
      {manages && entry.state === "proposed" && <button type="button" className="text-button" disabled={busy}
        onClick={() => void act(() => chatApi.changeFaq(conversation.id, entry.id, entry.version, "accept"))}>{t("chat.faq.accept")}</button>}
      {manages && <button type="button" className="text-button" disabled={busy}
        onClick={() => void act(() => chatApi.changeFaq(conversation.id, entry.id, entry.version, "remove"))}>{t("chat.faq.remove")}</button>}
    </li>)}</ul> : <p className="ch-note">{t("chat.faq.none")}</p>}
  </section>;
  const memoryList = <section className="ch-agent-memory" aria-label={t("chat.spaceMemory.title")}>
    <p className="ch-note">{t("chat.spaceMemory.intro")}</p>
    {memories.length ? <ul>{memories.map((entry) => editingMemory?.id === entry.id ? <li key={entry.id} className="ch-agent-memory-edit">
      <SelectControl aria-label={t("chat.spaceMemory.categoryLabel")} value={editingMemory.category} disabled={busy}
        onChange={(event) => setEditingMemory({ ...editingMemory, category: event.target.value as PlaceMemoryCategory })}>
        {spaceMemoryCategories.map((cat) => <option key={cat} value={cat}>{t(`chat.spaceMemory.category.${cat}`)}</option>)}
      </SelectControl>
      <input aria-label={t("chat.spaceMemory.editText")} value={editingMemory.text} maxLength={PLACE_MEMORY_TEXT_MAX} disabled={busy}
        onChange={(event) => setEditingMemory({ ...editingMemory, text: event.target.value })}/>
      <div className="dialog-actions">
        <button type="button" className="text-button" disabled={busy} onClick={() => setEditingMemory(undefined)}>{t("chat.spaceMemory.cancel")}</button>
        <button type="button" className="text-button" disabled={busy || !editingMemory.text.trim()}
          onClick={() => void act(() => chatApi.updateSpaceMemory(conversation.id, entry.id, editingMemory.version, { text: editingMemory.text.trim(), category: editingMemory.category })).then((done) => { if (done) setEditingMemory(undefined); })}>{t("chat.spaceMemory.save")}</button>
      </div>
    </li> : <li key={entry.id}>
      <span><small className="ch-chip">{t(`chat.spaceMemory.category.${entry.category}`)}</small>{entry.text}</span>
      {manages && <button type="button" className="text-button" disabled={busy}
        onClick={() => setEditingMemory({ id: entry.id, text: entry.text, category: entry.category, version: entry.version })}>{t("chat.spaceMemory.edit")}</button>}
      {manages && <button type="button" className="text-button" disabled={busy}
        onClick={() => void act(() => chatApi.forgetSpaceMemory(conversation.id, entry.id))}>{t("chat.spaceMemory.forget")}</button>}
    </li>)}</ul> : <p className="ch-note">{t("chat.spaceMemory.empty")}</p>}
    {manages && <div className="ch-agent-memory-add">
      <SelectControl aria-label={t("chat.spaceMemory.categoryLabel")} value={memoryCategory} disabled={busy}
        onChange={(event) => setMemoryCategory(event.target.value as PlaceMemoryCategory)}>
        {spaceMemoryCategories.map((cat) => <option key={cat} value={cat}>{t(`chat.spaceMemory.category.${cat}`)}</option>)}
      </SelectControl>
      <input aria-label={t("chat.spaceMemory.add")} value={memoryDraft} maxLength={PLACE_MEMORY_TEXT_MAX} disabled={busy}
        placeholder={t("chat.spaceMemory.placeholder")} onChange={(event) => setMemoryDraft(event.target.value)}/>
      <button type="button" className="text-button" disabled={busy || !memoryDraft.trim()}
        onClick={() => void act(() => chatApi.addSpaceMemory(conversation.id, memoryDraft.trim(), memoryCategory)).then((done) => { if (done) setMemoryDraft(""); })}>{t("chat.spaceMemory.add")}</button>
    </div>}
    {manages && memories.length > 0 && <button type="button" className="text-button destructive" disabled={busy}
      onClick={() => void act(() => chatApi.clearSpaceMemory(conversation.id))}>{t("chat.spaceMemory.clear")}</button>}
  </section>;
  const offers = read?.offers;
  const appointable = [
    ...(offers?.space ? [{ id: offers.space.id, icon: Users, hint: t("chat.spaceAgent.sharedHint"), label: t("chat.spaceAgent.dedicated") }] : []),
    ...(offers?.own ? [{ id: "", icon: Contact, hint: t("chat.spaceAgent.personalHint"), label: t("chat.spaceAgent.own", { name: offers.own.name }) }] : []),
    ...(offers?.organization ?? []).map((entry) => ({ id: entry.id, icon: Building, hint: t("chat.spaceAgent.organizationHint"), label: t("chat.spaceAgent.ofOrganization", { name: entry.name }) }))];
  const appointedBy = agent ? conversation.people.find((person) => person.id === agent.appointedBy)?.name ?? t("chat.someone") : "";
  const shown = agent && conversation.agent;

  const dutyList = <fieldset className="ch-agent-duties">
    <legend>{t("chat.spaceAgent.duties")}</legend>
    {spaceAgentDuties.map((duty) => {
      const built = spaceAgentDutiesBuilt.includes(duty);
      return <label key={duty} className="ch-check"><input type="checkbox" checked={duties.includes(duty)} disabled={!manages || !built || busy}
        onChange={(event) => setDuties(event.target.checked ? [...duties, duty] : duties.filter((entry) => entry !== duty))}/>
        <span>{t(`chat.spaceAgent.duty.${duty}`)}{!built && <small>{t("chat.spaceAgent.dutyLater")}</small>}</span></label>;
    })}
  </fieldset>;
  const sourceList = <section className="ch-agent-sources" aria-label={t("chat.spaceAgent.sources")}>
    <p className="ch-note">{t("chat.spaceAgent.sourcesMeans")}</p>
    {sources.length ? <ul>{sources.map((source) => <li key={`${source.type}/${source.id}`}>
      {source.restricted ? <><Lock size={16}/><span>{t("chat.spaceAgent.sourceRestricted")}</span></> : <span>{source.name ?? catalog.find((file) => file.id === source.id)?.name ?? source.id}</span>}
      {source.unreadableBy !== undefined && <small className={source.unreadableBy ? "ch-agent-unreadable" : undefined}>{t("chat.spaceAgent.unreadableBy", { count: source.unreadableBy })}</small>}
      {manages && <button type="button" className="ch-icon-button" disabled={busy} aria-label={t("chat.spaceAgent.removeSource", { name: source.name ?? t("chat.spaceAgent.sourceRestricted") })}
        onClick={() => setSources(sources.filter((entry) => entry !== source))}><X size={16}/></button>}
    </li>)}</ul> : <p className="ch-note">{t("chat.spaceAgent.noSources")}</p>}
    {manages && <button type="button" className="text-button" disabled={busy} onClick={() => setPicking(true)}>{t("chat.spaceAgent.addSource")}</button>}
  </section>;
  const toneField = <label className="ch-label">{t("chat.spaceAgent.tone")}
    <input value={tone} maxLength={500} disabled={!manages || busy} placeholder={t("chat.spaceAgent.tonePlaceholder")} onChange={(event) => setTone(event.target.value)}/></label>;
  const availableSkills = read?.availableSkills ?? [];
  const skillSection = <section className="ch-agent-skill" aria-label={t("chat.spaceAgent.skill")}>
    <h3>{t("chat.spaceAgent.skill")}</h3>
    {agent?.skill && <p className="ch-note">
      <strong>{agent.skill.name}</strong> · {agent.skill.source === "organization" ? t("chat.spaceAgent.skillOrg") : t("chat.spaceAgent.skillShipped")}
    </p>}
    {manages && availableSkills.length > 0 && <label className="ch-label">{t("chat.spaceAgent.skillChoose")}
      <SelectControl aria-label={t("chat.spaceAgent.skillChoose")} value={skillId} disabled={busy} onChange={(event) => setSkillId(event.target.value)}>
        <option value="">{t("chat.spaceAgent.skillDefault")}</option>
        {availableSkills.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}{entry.isDefault ? ` (${t("chat.spaceAgent.skillDefaultTag")})` : ""}</option>)}
      </SelectControl>
    </label>}
    {(manages || instructions) && <label className="ch-label">{t("chat.spaceAgent.instructions")}
      <textarea rows={2} maxLength={ROLE_INSTRUCTIONS_LIMIT} value={instructions} disabled={!manages || busy}
        aria-label={t("chat.spaceAgent.instructions")} placeholder={t("chat.spaceAgent.instructionsPlaceholder")}
        onChange={(event) => setInstructions(event.target.value)}/>
    </label>}
    <p className="ch-note">{t("chat.spaceAgent.skillSecurityNote")}</p>
  </section>;

  function identityEditor() {
    if (!manages || !dedicated || !IdentityFields) return null;
    const first = firstFace(dedicated.id);
    const current = face ?? agent?.agent.face ?? first;
    const name = displayName ?? dedicated.name;
    const label = name.trim() || t("chat.spaceAgent.fallback");
    return <details className="ch-agent-identity">
      <summary>
        <AgentAvatar agentId={dedicated.id} agentName={label} face={current} size={32}/>
        <span>
          <strong>{label} {agent && <AgentMark/>}</strong>
          <small>{shown && <>{whose(shown)} · </>}{t("chat.spaceAgent.identity")}</small>
        </span>
        <ChevronDown size={18} aria-hidden/>
      </summary>
      <Suspense fallback={<p role="status">{t("chat.loading")}</p>}>
        <IdentityFields seed={dedicated.id} label={label} name={name} face={current} first={first}
          disabled={busy} onName={setDisplayName} onFace={setFace}/>
      </Suspense>
    </details>;
  }

  const identity = identityEditor();
  const options = <div className="ch-agent-settings">
    {(agent || manages) && <>
      <AgentOptions title={t("chat.spaceAgent.sources")} icon={<FileText size={18} aria-hidden/>}>{sourceList}</AgentOptions>
      <AgentOptions title={t("chat.spaceAgent.behavior")} icon={<SlidersHorizontal size={18} aria-hidden/>}>
        {skillSection}
        {(manages || agent?.tone) && toneField}
      </AgentOptions>
      {(manages || rules.length > 0 || welcomeIntro || welcomeStart) &&
        <AgentOptions title={t("chat.spaceAgent.rules")} icon={<MessageSquareText size={18} aria-hidden/>}>{rulesSection}</AgentOptions>}
    </>}
    <AgentOptions title={t("chat.spaceMemory.title")} icon={<BookOpen size={18} aria-hidden/>}>{memoryList}</AgentOptions>
  </div>;

  return <Dialog title={<><AgentEntryMark size={22}/>{agent ? t("chat.spaceAgent.about") : t("chat.spaceAgent.title")}</>} onClose={onClose} wide className="ch-agent-dialog">
    <div className="ch-agent-body">
    {!read && !error && <p role="status">{t("chat.loading")}</p>}
    {agent && shown && <>
      {identity ?? <div className="ch-agent-card">
        <Avatar person={{ id: agent.agent.id, name: agent.agent.name, kind: "app", ...agentPortrait({ ...shown, ...agent.agent }) }} size={40}/>
        <span className="ch-member-name"><strong>{agent.agent.name} <AgentMark/></strong><small>{whose(shown)}</small></span>
      </div>}
      {manages ? <label className="ch-check ch-agent-mode">
        <input type="checkbox" role="switch" checked={(mode ?? agent.mode) === "managed"} disabled={busy}
          onChange={(event) => {
            const next = event.target.checked ? "managed" : "mentioned";
            setMode(next);
            void act(() => chatApi.agentMode(conversation.id, next)).then((done) => { if (!done) setMode(undefined); });
          }}/>
        <span><strong>{t("chat.spaceAgent.managed")}</strong><small>{t(`chat.spaceAgent.mode.${mode ?? agent.mode}Means`)}</small></span></label>
        : <p className="ch-agent-mode"><strong>{t(`chat.spaceAgent.mode.${agent.mode}`)}</strong> · {t(`chat.spaceAgent.mode.${agent.mode}Means`)}</p>}
      {dutyList}
      {options}
      {actRulesSection}
      {(manages || contacts.length > 0) && contactList}
      {faqList}
      {conversation.role === "manager" && <SpaceGovernance conversation={conversation} hasHousekeeping={agent.duties.includes("housekeeping")} onChanged={onChanged}/>}
      {/* The digest is the duty of summaries' (CA5): shown once that duty is on. */}
      {agent.duties.includes("summaries") && <DigestSection conversation={conversation} manages={manages}/>}
      {/* Daily stand-up on working days (CA7): shown once the stand-ups duty is on. */}
      {agent.duties.includes("standups") && <StandupSection conversation={conversation} manages={manages}/>}
      <p className="ch-note">{t("chat.spaceAgent.appointedBy", { name: appointedBy })}. {agent.expiresAt !== undefined
        ? t("chat.spaceAgent.until", { date: displayDate(agent.expiresAt, locale, { dateStyle: "long" }) }) : t("chat.spaceAgent.untilRevoked")}</p>
      <p className="ch-note">{t("chat.spaceAgent.whom", { name: appointedBy })}</p>
      {!manages && <p className="ch-note">{t(`chat.why.${(may as { why: string }).why}`)}</p>}
    </>}
    {read && !agent && <>
      {!manages && <p>{t("chat.spaceAgent.none")}</p>}
      {manages && <>
        {appointable.length ? <fieldset className="ch-agent-identities"><legend>{t("chat.spaceAgent.which")}</legend>
          {appointable.map(({ id, icon: Icon, label, hint }, index) => <label key={id || "own"} className="ch-agent-option">
            <Icon size={20} aria-hidden/>
            <span><strong>{label}</strong><small id={hintId + index}>{hint}</small></span>
            <input type="radio" name="ch-agent-choice" aria-label={label} aria-describedby={hintId + index} checked={choice === id} disabled={busy} onChange={() => setChoice(id)}/>
          </label>)}
        </fieldset> : <p className="ch-note" role="note">{t("chat.spaceAgent.noOwn")}</p>}
        {identity}
        {dutyList}
        <p className="ch-agent-start"><MessageSquareText size={16} aria-hidden/>{t("chat.spaceAgent.startMode")}</p>
      </>}
      {options}
      {!manages && <p className="ch-note" role="note">{t(`chat.why.${(may as { why: string }).why}`)}</p>}
    </>}
    </div>
    {error && <p className="ch-error" role="alert">{error}</p>}
    <div className="dialog-actions">
      {/* Any manager stops it, also where the organization turned agents off since (AGH-004). */}
      {agent && conversation.role === "manager" && <button type="button" className="text-button destructive" disabled={busy} onClick={() => setStopping(true)}>{t("chat.spaceAgent.stop")}</button>}
      <button type="button" className="text-button" onClick={onClose}>{t("chat.close")}</button>
      {agent && manages && <button type="button" className="text-button ch-agent-primary" disabled={busy}
        onClick={() => void act(() => chatApi.updateAgent(conversation.id, agent.revision, settings), true)}>{t("chat.spaceAgent.save")}</button>}
      {!agent && read && <button type="button" className="text-button ch-agent-primary" disabled={!manages || busy || choice === undefined} title={manages ? undefined : t(`chat.why.${(may as { why: string }).why}`)}
        onClick={() => void act(() => chatApi.appointAgent(conversation.id, { ...settings, ...(choice ? { agent: choice } : {}) }), true)}>{t("chat.spaceAgent.appoint")}</button>}
    </div>
    {/* The workspace's one picker (OD3): files and whole folders, as sources the agent may read. */}
    {picking && <FilePicker title={t("chat.addFromDrive")} action={t("chat.insert")} multiple folders limit={SPACE_AGENT_SOURCES_MAX} already={sources.map((source) => source.id)}
      onClose={() => setPicking(false)} onPick={({ files }) => {
      setSources([...sources, ...files.filter((file) => !sources.some((source) => source.id === file.id)).map((file) => ({ type: sourceType(file), id: file.id, name: file.name }))]);
      setPicking(false);
    }}/>}
    {stopping && agent && <ConfirmDialog title={t("chat.spaceAgent.stopTitle", { name: agent.agent.name })} text={t("chat.spaceAgent.stopText")} action={t("chat.spaceAgent.stop")}
      onClose={() => setStopping(false)} onConfirm={async () => { await chatApi.stopAgent(conversation.id); onChanged(); onClose(); }}/>}
  </Dialog>;
}
