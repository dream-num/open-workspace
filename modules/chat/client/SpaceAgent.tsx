import { spaceAgentDutiesBuilt, type ConversationAgent, type ConversationView } from "@open-workspace/chat-contracts";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDate, type WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { Lock, X } from "@open-workspace/client-core/ui/icons";
import { spaceAgentDuties, spaceSourceTypes, type SpaceAgentDuty, type SpaceAgentView } from "@open-workspace/core/space-agent";
import { useEffect, useState } from "react";
import { chatApi, type SpaceAgentRead } from "./api";
import { ConfirmDialog, Dialog, DrivePicker } from "./Dialogs";
import { Avatar } from "./Message";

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
  return (agent: Pick<ConversationAgent, "kind" | "of">) => agent.kind === "organization" || !agent.of ? t("chat.spaceAgent.organization") : t("chat.spaceAgent.of", { person: agent.of.name });
}

/** The agent in the space's header, beside the member count: its face, name, the mark and its mode. */
export function SpaceAgentEntry({ agent, onOpen }: { agent: ConversationAgent; onOpen(): void }) {
  const t = useT();
  const whose = useWhose();
  const mode = t(`chat.spaceAgent.mode.${agent.mode}`);
  return <button type="button" className="ch-space-agent" data-mode={agent.mode} onClick={onOpen}
    aria-label={t("chat.spaceAgent.open", { name: agent.name, whose: whose(agent), mode })} title={`${agent.name} · ${whose(agent)} · ${mode}`}>
    <Avatar person={{ id: agent.id, name: agent.name, kind: "app", ...(agent.face ? { face: agent.face } : {}) }} size={20}/>
    <span className="ch-space-agent-name">{agent.name}</span><AgentMark/>
    <span className="ch-space-agent-mode">{mode}</span>
  </button>;
}

/** The agent's row at the top of the member list: it is listed apart from the people, as the space's agent. */
export function SpaceAgentMember({ agent, onOpen }: { agent: ConversationAgent; onOpen(): void }) {
  const t = useT();
  const whose = useWhose();
  return <li className="ch-agent-member">
    <Avatar person={{ id: agent.id, name: agent.name, kind: "app", ...(agent.face ? { face: agent.face } : {}) }} size={32}/>
    <span className="ch-member-name"><strong>{agent.name} <AgentMark/></strong><small>{whose(agent)} · {t(`chat.spaceAgent.mode.${agent.mode}`)}</small></span>
    <button type="button" className="text-button" onClick={onOpen}>{t("chat.spaceAgent.about")}</button>
  </li>;
}

type Source = { type: string; id: string; name?: string; restricted?: true; unreadableBy?: number };
/** A Drive folder or file named as a source, by its resource type. */
const sourceType = (file: WorkspaceFile) => file.kind === "folder" ? spaceSourceTypes[0] : spaceSourceTypes[1];

/**
 * "Agent for this space": about the agent for everyone, and for a manager who may, appointing it, its mode, duties,
 * tone and sources, and stopping it. What cannot be done says why (CAT-31); duties no package built yet are shown
 * disabled, never as if they did something.
 */
export function SpaceAgentDialog({ conversation, catalog, onClose, onChanged }: { conversation: ConversationView; catalog: WorkspaceFile[]; onClose(): void; onChanged(): void }) {
  const t = useT();
  const locale = useLocale();
  const whose = useWhose();
  const [read, setRead] = useState<SpaceAgentRead>();
  const [error, setError] = useState("");
  const [choice, setChoice] = useState<string>();
  const [duties, setDuties] = useState<SpaceAgentDuty[]>([]);
  const [tone, setTone] = useState("");
  const [sources, setSources] = useState<Source[]>([]);
  const [picking, setPicking] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [busy, setBusy] = useState(false);
  // The switch shows what was asked at once, and goes back if the server refuses it.
  const [mode, setMode] = useState<SpaceAgentView["mode"]>();
  const may = conversation.may.appointAgent;
  const load = () => void chatApi.spaceAgent(conversation.id).then((found) => {
    setRead(found);
    const agent = found.agent;
    setDuties(agent?.duties ?? []);
    setTone(agent?.tone ?? "");
    setSources(agent?.sources ?? []);
    setMode(undefined);
    setChoice((current) => current ?? (found.offers?.own ? "" : found.offers?.organization[0]?.id));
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
  const settings = { duties, tone, sources: sources.map(({ type, id }) => ({ type, id })) };
  const offers = read?.offers;
  const appointable = [...(offers?.own ? [{ id: "", label: t("chat.spaceAgent.own", { name: offers.own.name }) }] : []),
    ...(offers?.organization ?? []).map((entry) => ({ id: entry.id, label: t("chat.spaceAgent.ofOrganization", { name: entry.name }) }))];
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
    <h3>{t("chat.spaceAgent.sources")}</h3>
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

  return <Dialog title={agent ? t("chat.spaceAgent.about") : t("chat.spaceAgent.title")} onClose={onClose} wide className="ch-agent-dialog">
    {!read && !error && <p role="status">{t("chat.loading")}</p>}
    {agent && shown && <>
      <div className="ch-agent-card">
        <Avatar person={{ id: agent.agent.id, name: agent.agent.name, kind: "app", ...(agent.agent.face ? { face: agent.agent.face } : {}) }} size={40}/>
        <span className="ch-member-name"><strong>{agent.agent.name} <AgentMark/></strong><small>{whose(shown)}</small></span>
      </div>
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
      {(manages || agent.tone) && toneField}
      {sourceList}
      <p className="ch-note">{t("chat.spaceAgent.appointedBy", { name: appointedBy })}. {agent.expiresAt !== undefined
        ? t("chat.spaceAgent.until", { date: displayDate(agent.expiresAt, locale, { dateStyle: "long" }) }) : t("chat.spaceAgent.untilRevoked")}</p>
      <p className="ch-note">{t("chat.spaceAgent.whom", { name: appointedBy })}</p>
      {!manages && <p className="ch-note">{t(`chat.why.${(may as { why: string }).why}`)}</p>}
    </>}
    {read && !agent && <>
      <p>{t("chat.spaceAgent.none")}</p>
      <p className="ch-note">{t("chat.spaceAgent.noneMeans")}</p>
      {manages && <>
        {appointable.length ? <fieldset className="ch-agent-choice"><legend>{t("chat.spaceAgent.which")}</legend>
          {appointable.map((entry) => <label key={entry.id || "own"} className="ch-check"><input type="radio" name="ch-agent-choice" checked={choice === entry.id} disabled={busy}
            onChange={() => setChoice(entry.id)}/><span>{entry.label}</span></label>)}
        </fieldset> : <p className="ch-note" role="note">{t("chat.spaceAgent.noOwn")}</p>}
        {dutyList}
        {toneField}
        {sourceList}
      </>}
      {!manages && <p className="ch-note" role="note">{t(`chat.why.${(may as { why: string }).why}`)}</p>}
    </>}
    {error && <p className="ch-error" role="alert">{error}</p>}
    <div className="dialog-actions">
      {/* Any manager stops it, also where the organization turned agents off since (AGH-004). */}
      {agent && conversation.role === "manager" && <button type="button" className="text-button destructive" disabled={busy} onClick={() => setStopping(true)}>{t("chat.spaceAgent.stop")}</button>}
      <button type="button" className="text-button" onClick={onClose}>{t("chat.close")}</button>
      {agent && manages && <button type="button" className="text-button" disabled={busy}
        onClick={() => void act(() => chatApi.updateAgent(conversation.id, agent.revision, settings), true)}>{t("chat.spaceAgent.save")}</button>}
      {!agent && read && <button type="button" className="text-button" disabled={!manages || busy || choice === undefined} title={manages ? undefined : t(`chat.why.${(may as { why: string }).why}`)}
        onClick={() => void act(() => chatApi.appointAgent(conversation.id, { ...settings, ...(choice ? { agent: choice } : {}) }), true)}>{t("chat.spaceAgent.appoint")}</button>}
    </div>
    {picking && <DrivePicker catalog={catalog} folders onClose={() => setPicking(false)} onPick={(files) => {
      setSources([...sources, ...files.filter((file) => !sources.some((source) => source.id === file.id)).map((file) => ({ type: sourceType(file), id: file.id, name: file.name }))]);
      setPicking(false);
    }}/>}
    {stopping && agent && <ConfirmDialog title={t("chat.spaceAgent.stopTitle", { name: agent.agent.name })} text={t("chat.spaceAgent.stopText")} action={t("chat.spaceAgent.stop")}
      onClose={() => setStopping(false)} onConfirm={async () => { await chatApi.stopAgent(conversation.id); onChanged(); onClose(); }}/>}
  </Dialog>;
}
