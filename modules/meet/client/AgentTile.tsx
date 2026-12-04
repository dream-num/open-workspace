import { useCallback, useEffect, useState } from "react";
import { appById } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { CirclePause, Play, StopCircle } from "@open-workspace/client-core/ui/icons";
import { routes } from "@open-workspace/core/api";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import { firstFace, type AgentFace, type FaceState } from "@open-workspace/core/agent-face";
import type { ListeningState, ParticipantView } from "@open-workspace/core/call";
import type { AgentState, CallAgentSettings, MayAppoint } from "@open-workspace/core/call-agent";
import { PLACE_MEMORY_TEXT_MAX, type PlaceMemoryCategory, type PlaceMemoryEntry } from "@open-workspace/core/place-memory";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { Avatar } from "./common";

/*
 * The agent that hosts a meeting, as the page shows it (MA1; requirements-agent-host, AGH-100 to AGH-105, AGH-175,
 * AGH-309; docs/design/agent-host.md, section 2; docs/ui/meet.md, "The hosting agent"). Google Meet has no agent that
 * joins as a participant: the tile, the mark and the pill are built from Meet's own tiles, its status pills and its
 * lobby card for Gemini's notes, and say what they take from each.
 *
 * - The agent publishes no video: each page draws its face from the face's definition, with what it is doing, still
 *   where nothing may move or less motion is asked for, or while it is held, blocked or reconnecting.
 * - Wherever its name is shown it carries the "AI" mark, and its name says whose agent it is.
 * - What it does is said in words beside the face and announced to screen readers.
 * - Appointing is disabled with the reason the server gives as a code: never offered where it cannot work.
 */

const capability = (id: string) => id;
const LISTEN_SET = capability("meet.listening.set");

async function listeningAvailability(): Promise<string | undefined> {
  const response = await fetch(routes.capabilities, { cache: "no-store" });
  if (!response.ok) return undefined;
  const entry = (await response.json() as CatalogEntry[]).find((each) => each.id === LISTEN_SET);
  if (!entry) return "";
  return entry.availability.state === "ready" ? undefined : entry.availability.reason ?? "";
}

export interface HostingAgent {
  delegation?: AgentDelegation;
  participant?: ParticipantView;
  state?: AgentState;
  listening?: ListeningState[];
  settings?: CallAgentSettings;
  waiting?: boolean;
  appoint?: MayAppoint;
}

/** The hosting agent of a call or a meeting, read again whenever `tick` changes or an appointment or listening state changes. */
export function useHostingAgent(which: { call?: string; meeting?: string } | undefined, tick?: unknown) {
  const [agent, setAgent] = useState<HostingAgent>();
  const call = which?.call, meeting = which?.meeting;
  const read = useCallback(() => {
    if (!call && !meeting) return;
    void callCapability<HostingAgent>("meet.agent.get", call ? { call } : { meeting }).then(setAgent, () => setAgent(undefined));
  }, [call, meeting]);
  useEffect(read, [read, tick]);
  useLiveEvents(["meet.agent.*", "meet.listening.*"], read, read);
  return { agent, refresh: read };
}

/** The face of a state, as the copilot's face component draws it. */
const faceStates: Record<AgentState, FaceState> = {
  idle: "idle", listening: "working", thinking: "thinking", speaking: "working", presenting: "working", waiting: "waiting", held: "idle", blocked: "blocked",
};

/** The "AI" mark: beside an agent's name wherever it is shown (AGH-100, WSA-031). */
export function AgentMark() {
  const t = useT();
  return <span className="mh-mark" title={t("meet.hosting.markTitle")} aria-label={t("meet.hosting.markTitle")}>{t("meet.hosting.mark")}</span>;
}

/** The agent's face from an explicit face/id/name, for notices before joining or in the stage bar. */
function FaceByMeta({ id, name, face, size, state, still }: { id: string; name: string; face?: AgentFace; size: number; state?: AgentState; still?: boolean }) {
  const Face = appById("copilot")?.AgentFace;
  if (!Face) return <Avatar name={name} size={size}/>;
  return <Face face={face ?? firstFace(id)} seed={id} label={name} size={size}
    state={faceStates[state ?? "idle"]} still={still || state === "held" || state === "blocked"}/>;
}

/** The agent's face, drawn from its definition; its initial where the face component is not installed. */
export function AgentFaceOf({ person, size, state, still }: { person: ParticipantView; size: number; state?: AgentState; still?: boolean }) {
  return <FaceByMeta id={person.user.id} name={person.user.name} face={person.agent?.face} size={size} state={state} still={still}/>;
}

/** What the agent is doing, in words. */
export function useAgentStateText() {
  const t = useT();
  return (state: AgentState | undefined, reconnecting: boolean) => reconnecting ? t("meet.hosting.state.reconnecting") : t(`meet.hosting.state.${state ?? "idle"}`);
}

/** The agent's tile: its face on the tile's colour, the mark, its name, and what it does (AGH-101). */
export function AgentTile({ person, state, phone }: { person: ParticipantView; state?: AgentState; phone: boolean }) {
  const t = useT();
  const said = useAgentStateText();
  // Its endpoint is the server's; reconnecting means the worker that held it was lost, and another is taking it over.
  const reconnecting = person.endpoints.some((endpoint) => endpoint.state === "reconnecting" || endpoint.state === "joining");
  return <div className="mc-tile mc-agent" data-participant={person.user.name} data-testid="tile" data-kind="agent">
    <div className="mc-agent-face"><AgentFaceOf person={person} size={phone ? 64 : 96} state={state} still={reconnecting}/></div>
    <span className="mc-agent-state" role="status" aria-live="polite">{said(state, reconnecting)}</span>
    <span className="mc-agent-mark"><AgentMark/></span>
    {reconnecting && <span className="mc-reconnecting" aria-hidden>{t("meet.call.personReconnecting")}</span>}
    <span className="mc-name">{person.user.name}</span>
  </div>;
}

/** The roster line: "Mochi · Ada's agent", the mark, its role and what it does. */
export function AgentPerson({ person, state }: { person: ParticipantView; state?: AgentState }) {
  const t = useT();
  const said = useAgentStateText();
  const reconnecting = person.endpoints.some((endpoint) => endpoint.state === "reconnecting" || endpoint.state === "joining");
  return <li className="mp-person mp-agent" data-kind="agent">
    <AgentFaceOf person={person} size={32} state={state} still/>
    <span><span className="mp-agent-name">{person.user.name}<AgentMark/></span>
      <small>{[t(`meet.role.${person.role}`), person.agent?.hosting ? t("meet.hosting.hosting") : undefined, said(state, reconnecting)].filter(Boolean).join(" · ")}</small>
    </span>
  </li>;
}

/** That an agent hosts the call, at the top of the stage for everyone: Meet's status pills (AGH-005, AGH-102). */
export function AgentPill({ agent }: { agent?: HostingAgent }) {
  const t = useT();
  if (!agent?.participant || !agent.delegation) return null;
  return <div className="mc-agent-pill" role="status"><AgentMark/>{t("meet.hosting.pill", { name: agent.participant.user.name })}</div>;
}

/**
 * Visible notice to every participant while an agent hears the room, and whether notes are taken (MA2; AGH-111,
 * AGH-114, HAT-29). Hidden when hearing is off, when the agent stopped, or when only personal captions are on.
 */
export function ListeningPill({ listening, participants }: { listening: readonly ListeningState[]; participants: readonly ParticipantView[] }) {
  const t = useT();
  if (!listening.length) return null;
  return <>{listening.map((entry) => {
    const person = participants.find((each) => each.id === entry.participant);
    const name = person?.user.name ?? entry.name;
    const face = person?.agent?.face ?? entry.face;
    const text = name
      ? t(entry.notes ? "meet.hosting.listeningNotes" : "meet.hosting.listening", { name })
      : t(entry.notes ? "meet.hosting.listeningNotesDefault" : "meet.hosting.listeningDefault");
    return <div key={entry.participant} className="mc-listening-pill" data-testid="listening-notice" data-notes={entry.notes ? "true" : "false"} role="status" aria-live="polite">
      <FaceByMeta id={person?.user.id ?? entry.participant} name={name ?? t("meet.hosting.mark")} face={face} size={24} state="listening"/>
      <AgentMark/>
      <span>{text}</span>
    </div>;
  })}</>;
}

/** Why the caller cannot appoint, as the page says it. */
function useRefusal() {
  const t = useT();
  return (appoint: MayAppoint | undefined) => appoint && !appoint.allowed ? t(`meet.hosting.refusal.${appoint.reason ?? "not_host"}`) : undefined;
}

const seriesMemoryCategories: readonly PlaceMemoryCategory[] = ["decision", "action_item", "parked", "preference", "note"];

/**
 * Shared memory for a meeting series (AX3; AGH-015, AGH-016): decisions, open action items, parked items and
 * host preferences recalled at the next occurrence's opening, strictly apart from personal memory.
 */
function SeriesMemorySection({ meeting, canManage }: { meeting: string; canManage: boolean }) {
  const t = useT();
  const [entries, setEntries] = useState<PlaceMemoryEntry[]>([]);
  const [category, setCategory] = useState<PlaceMemoryCategory>("decision");
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string; category: PlaceMemoryCategory; version: number }>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  const load = useCallback(() => {
    void callCapability<{ entries: PlaceMemoryEntry[] }>("copilot.place.memory.list", { placeKind: "meeting_series", placeId: meeting })
      .then((found) => setEntries(found.entries), () => setEntries([]));
  }, [meeting]);
  useEffect(load, [load]);

  const act = async (work: () => Promise<unknown>) => {
    setProblem(undefined); setBusy(true);
    try { await work(); load(); return true; }
    catch (error) { setProblem(errorText(error)); return false; }
    finally { setBusy(false); }
  };

  return <div className="mh-memory" role="region" aria-label={t("meet.seriesMemory.title")}>
    <h4>{t("meet.seriesMemory.title")}</h4>
    <p className="mh-hint">{t("meet.seriesMemory.intro")}</p>
    {entries.length ? <ul className="mh-memory-list">{entries.map((entry) => editing?.id === entry.id ? <li key={entry.id} className="mh-memory-edit">
      <select aria-label={t("meet.seriesMemory.categoryLabel")} value={editing.category} disabled={busy}
        onChange={(event) => setEditing({ ...editing, category: event.target.value as PlaceMemoryCategory })}>
        {seriesMemoryCategories.map((cat) => <option key={cat} value={cat}>{t(`meet.seriesMemory.category.${cat}`)}</option>)}
      </select>
      <input aria-label={t("meet.seriesMemory.editText")} value={editing.text} maxLength={PLACE_MEMORY_TEXT_MAX} disabled={busy}
        onChange={(event) => setEditing({ ...editing, text: event.target.value })}/>
      <div className="mh-actions">
        <button type="button" className="mh-action" disabled={busy || !editing.text.trim()}
          onClick={() => void act(() => callCapability("copilot.place.memory.update", { placeKind: "meeting_series", placeId: meeting, id: entry.id, expectedVersion: editing.version, text: editing.text.trim(), category: editing.category })).then((ok) => { if (ok) setEditing(undefined); })}>{t("meet.seriesMemory.save")}</button>
        <button type="button" className="mh-action" disabled={busy} onClick={() => setEditing(undefined)}>{t("meet.seriesMemory.cancel")}</button>
      </div>
    </li> : <li key={entry.id}>
      <span className="mh-memory-text"><span className="mh-memory-chip">{t(`meet.seriesMemory.category.${entry.category}`)}</span>{entry.text}</span>
      {canManage && <span className="mh-memory-btns">
        <button type="button" className="mh-memory-btn" disabled={busy} onClick={() => setEditing({ id: entry.id, text: entry.text, category: entry.category, version: entry.version })}>{t("meet.seriesMemory.edit")}</button>
        <button type="button" className="mh-memory-btn" disabled={busy} onClick={() => void act(() => callCapability("copilot.place.memory.forget", { placeKind: "meeting_series", placeId: meeting, id: entry.id }))}>{t("meet.seriesMemory.forget")}</button>
      </span>}
    </li>)}</ul> : <p className="mh-hint">{t("meet.seriesMemory.empty")}</p>}
    {canManage && <div className="mh-memory-add">
      <select aria-label={t("meet.seriesMemory.categoryLabel")} value={category} disabled={busy}
        onChange={(event) => setCategory(event.target.value as PlaceMemoryCategory)}>
        {seriesMemoryCategories.map((cat) => <option key={cat} value={cat}>{t(`meet.seriesMemory.category.${cat}`)}</option>)}
      </select>
      <input aria-label={t("meet.seriesMemory.add")} value={draft} maxLength={PLACE_MEMORY_TEXT_MAX} disabled={busy}
        placeholder={t("meet.seriesMemory.placeholder")} onChange={(event) => setDraft(event.target.value)}/>
      <button type="button" className="mh-memory-btn" disabled={busy || !draft.trim()}
        onClick={() => void act(() => callCapability("copilot.place.memory.add", { placeKind: "meeting_series", placeId: meeting, text: draft.trim(), category })).then((ok) => { if (ok) setDraft(""); })}>{t("meet.seriesMemory.add")}</button>
    </div>}
    {canManage && entries.length > 0 && <button type="button" className="mh-memory-btn mh-stop" disabled={busy}
      onClick={() => void act(() => callCapability("copilot.place.memory.clear", { placeKind: "meeting_series", placeId: meeting }))}>{t("meet.seriesMemory.clear")}</button>}
    {problem && <p className="mp-problem" role="alert">{problem}</p>}
  </div>;
}

/**
 * The host's controls for the agent, in the call (AGH-102, AGH-175): appoint where one may, and once it hosts, take
 * over, let it host again and stop it, each disabled with the reason for whoever may not.
 */
export function HostingAgentControls({ call, meeting, agent, listening, me, refresh }: { call: string; meeting?: string; agent?: HostingAgent; listening?: readonly ListeningState[]; me?: string; refresh(): void }) {
  const t = useT();
  const said = useAgentStateText();
  const refusal = useRefusal();
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [hearWhy, setHearWhy] = useState<string>();
  // Read afresh whenever the controls open: what the organization allows changes without the call changing.
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    let active = true;
    void listeningAvailability().then((reason) => { if (active) setHearWhy(reason === undefined ? undefined : reason || t("meet.hosting.hearUnavailable")); }, () => undefined);
    return () => { active = false; };
  }, [call, t]);
  const act = async (work: () => Promise<unknown>) => {
    setProblem(undefined); setBusy(true);
    try { await work(); refresh(); } catch (error) { setProblem(errorText(error)); } finally { setBusy(false); }
  };
  const person = agent?.participant;
  const held = agent?.state === "held";
  const why = refusal(agent?.appoint);
  const notAppointer = agent?.delegation && agent.delegation.appointedBy !== me ? t("meet.hosting.onlyAppointer") : undefined;
  const activeListening = listening ?? agent?.listening ?? [];
  const isListening = Boolean(person && activeListening.some((entry) => entry.participant === person.id));
  const notesOn = Boolean(agent?.settings?.notes);
  const listenDisabledReason = agent?.delegation && agent.delegation.appointedBy !== me ? t("meet.hosting.onlyHostListen") : (!isListening ? hearWhy : undefined);
  return <section className="mh-controls" aria-labelledby="mh-title">
    <h3 id="mh-title">{t("meet.hosting.title")}</h3>
    {person && agent?.delegation ? <>
      <div className="mp-person mp-agent">
        <AgentFaceOf person={person} size={32} state={agent.state} still/>
        <span><span className="mp-agent-name">{person.user.name}<AgentMark/></span>
          <small>{said(agent.state, person.endpoints.some((endpoint) => endpoint.state === "reconnecting" || endpoint.state === "joining"))}</small></span>
      </div>
      <div className="mh-hearing">
        <label className="mh-toggle" title={listenDisabledReason}>
          <span>{t("meet.hosting.hearLabel")}</span>
          <input type="checkbox" role="switch" checked={isListening} disabled={busy || !!listenDisabledReason}
            aria-label={t("meet.hosting.hearLabel")}
            onChange={(event) => void act(() => callCapability("meet.listening.set", { call, on: event.target.checked }))}/>
        </label>
        {listenDisabledReason && <p className="mh-why">{listenDisabledReason}</p>}
        <label className="mh-toggle" title={notAppointer}>
          <span>{t("meet.hosting.notesLabel")}</span>
          <input type="checkbox" role="switch" checked={notesOn} disabled={busy || !!notAppointer}
            aria-label={t("meet.hosting.notesLabel")}
            onChange={(event) => void act(() => callCapability("meet.agent.update", { call, revision: agent.delegation!.revision, notes: event.target.checked }))}/>
        </label>
        <p className="mh-hint">{t("meet.hosting.notesHint")}</p>
      </div>
      <div className="mh-actions">
        {held
          ? <button type="button" className="mh-action" disabled={busy || !!notAppointer} title={notAppointer} onClick={() => void act(() => callCapability("meet.agent.resume", { call }))}><Play size={20}/>{t("meet.hosting.resume")}</button>
          : <button type="button" className="mh-action" disabled={busy} onClick={() => void act(() => callCapability("meet.agent.hold", { call }))}><CirclePause size={20}/>{t("meet.hosting.hold")}</button>}
        <button type="button" className="mh-action mh-stop" disabled={busy} onClick={() => void act(() => callCapability("meet.agent.stop", { call }))}><StopCircle size={20}/>{t("meet.hosting.stop")}</button>
      </div>
      {held && notAppointer && <p className="mh-why">{notAppointer}</p>}
    </> : <>
      <p>{t("meet.hosting.explain")}</p>
      <button type="button" className="mh-appoint" disabled={busy || !!why} title={why} onClick={() => void act(() => callCapability("meet.agent.appoint", { call }))}>{t("meet.hosting.appoint")}</button>
      {why && <p className="mh-why">{why}</p>}
    </>}
    {meeting && <SeriesMemorySection meeting={meeting} canManage/>}
    {problem && <p className="mp-problem" role="alert">{problem}</p>}
  </section>;
}

/**
 * Before joining (AGH-102, AGH-111): who hosts with their agent, whether an agent is already listening (and taking
 * notes) to everyone — including late joiners with only the meeting link — and for its host, a card to appoint their
 * own agent, after Google Meet's lobby card for Gemini's notes.
 */
export function LobbyAgent({ meeting, host, listening }: { meeting: string; host: { id: string; name: string }; listening?: readonly ListeningState[] }) {
  const t = useT();
  const refusal = useRefusal();
  const { agent, refresh } = useHostingAgent({ meeting });
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const activeListening = agent?.listening?.length ? agent.listening : (listening ?? []);
  const listeningNotice = activeListening.length > 0 && <>{activeListening.map((entry) => {
    const name = agent?.participant?.id === entry.participant ? agent.participant.user.name : entry.name;
    const face = agent?.participant?.id === entry.participant ? agent.participant.agent?.face : entry.face;
    const text = name
      ? t(entry.notes ? "meet.hosting.listeningNotes" : "meet.hosting.listening", { name })
      : t(entry.notes ? "meet.hosting.listeningNotesDefault" : "meet.hosting.listeningDefault");
    return <div key={entry.participant} className="mg-listening" data-testid="lobby-listening-notice" data-notes={entry.notes ? "true" : "false"} role="status">
      <FaceByMeta id={agent?.participant?.user.id ?? entry.participant} name={name ?? t("meet.hosting.mark")} face={face} size={24} state="listening"/>
      <AgentMark/>
      <span>{text}</span>
    </div>;
  })}</>;
  if (!agent) return listeningNotice || null;
  const act = async (work: () => Promise<unknown>) => {
    setProblem(undefined); setBusy(true);
    try { await work(); refresh(); } catch (error) { setProblem(errorText(error)); } finally { setBusy(false); }
  };
  const mine = agent.appoint?.reason !== "not_host" && agent.appoint?.reason !== "not_meeting" && agent.appoint?.reason !== "agent";
  if (agent.delegation || agent.waiting) {
    const name = agent.participant?.user.name;
    return <>
      {listeningNotice}
      <div className="mg-agent" role="status"><AgentMark/>
        <span>{name ? t("meet.hosting.lobbyHosting", { name }) : t("meet.hosting.lobbyWaiting", { host: host.name })}</span>
        {agent.waiting && mine && <button type="button" className="mg-agent-undo" disabled={busy} onClick={() => void act(() => callCapability("meet.agent.stop", { meeting }))}>{t("meet.hosting.cancel")}</button>}
        {problem && <span role="alert">{problem}</span>}
      </div>
    </>;
  }
  if (!mine) return listeningNotice || null;
  const why = refusal(agent.appoint);
  return <>
    {listeningNotice}
    <div className="mg-agent-card">
      <AgentMark/>
      <span className="mg-agent-text"><strong>{t("meet.hosting.lobbyTitle")}</strong><small>{why ?? t("meet.hosting.lobbyLine")}</small></span>
      <button type="button" className="mg-agent-start" disabled={busy || !!why} title={why} onClick={() => void act(() => callCapability("meet.agent.appoint", { meeting }))}>{t("meet.hosting.lobbyAppoint")}</button>
      {problem && <span className="mp-problem" role="alert">{problem}</span>}
    </div>
  </>;
}
