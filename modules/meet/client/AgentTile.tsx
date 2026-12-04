import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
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
import type { AgentState, CallAgentFloor, CallAgentSettings, CallAgentSummary, MayAppoint } from "@open-workspace/core/call-agent";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { Avatar, MEET_EVENTS, type MeetingView } from "./common";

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
  agents?: CallAgentSummary[];
  floor?: CallAgentFloor;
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

/** The agent's tile: its face on the tile's colour, the mark, its name, and what it does (AGH-101, AGH-190). */
export function AgentTile({ person, state, phone }: { person: ParticipantView; state?: AgentState; phone: boolean }) {
  const t = useT();
  const said = useAgentStateText();
  // Its endpoint is the server's; reconnecting means the worker that held it was lost, and another is taking it over.
  const reconnecting = person.endpoints.some((endpoint) => endpoint.state === "reconnecting" || endpoint.state === "joining");
  const agentRole = person.agent?.role ?? (person.agent?.hosting ? "host" : "attending");
  return <div className="mc-tile mc-agent" data-participant={person.user.name} data-testid="tile" data-kind="agent" data-agent-role={agentRole}>
    <div className="mc-agent-face"><AgentFaceOf person={person} size={phone ? 64 : 96} state={state} still={reconnecting}/></div>
    <span className="mc-agent-state" role="status" aria-live="polite">{said(state, reconnecting)}</span>
    {agentRole === "attending" && person.agent?.forName && (
      <span className="mc-agent-for" data-testid="attending-badge">{t("meet.hosting.attendingFor", { name: person.agent.forName })}</span>
    )}
    <span className="mc-agent-mark"><AgentMark/></span>
    {reconnecting && <span className="mc-reconnecting" aria-hidden>{t("meet.call.personReconnecting")}</span>}
    <span className="mc-name">{person.user.name}</span>
  </div>;
}

/** The roster line: "Mochi · Ada's agent", the mark, its role, what it does, and host floor controls (AGH-025, AGH-190). */
export function AgentPerson({ person, state, call, host, summary, hasFloor, onFloorChanged }: {
  person: ParticipantView; state?: AgentState; call?: string; host?: boolean;
  summary?: CallAgentSummary; hasFloor?: boolean; onFloorChanged?: () => void;
}) {
  const t = useT();
  const said = useAgentStateText();
  const [busy, setBusy] = useState(false);
  const reconnecting = person.endpoints.some((endpoint) => endpoint.state === "reconnecting" || endpoint.state === "joining");
  const agentRole = person.agent?.role ?? (person.agent?.hosting ? "host" : "attending");
  const toggleFloor = async () => {
    if (!call || !summary) return;
    setBusy(true);
    try {
      await callCapability("meet.agent.floor", hasFloor ? { call } : { call, delegation: summary.delegation });
      onFloorChanged?.();
    } finally {
      setBusy(false);
    }
  };
  return <li className="mp-person mp-agent" data-kind="agent" data-agent-role={agentRole}>
    <AgentFaceOf person={person} size={32} state={state} still/>
    <span><span className="mp-agent-name">{person.user.name}<AgentMark/></span>
      {agentRole === "attending" && person.agent?.forName && (
        <span className="mp-agent-for" data-testid="attending-for">{t("meet.hosting.attendingFor", { name: person.agent.forName })}</span>
      )}
      <small>{[person.role === "participant" ? "" : t(`meet.role.${person.role}`), agentRole === "host" ? t("meet.hosting.hosting") : t("meet.hosting.attending"), said(state, reconnecting)].filter(Boolean).join(" · ")}</small>
    </span>
    {host && agentRole === "attending" && call && summary && (
      <button type="button" className="mp-floor" data-testid="give-floor-button" disabled={busy} aria-pressed={Boolean(hasFloor)} onClick={() => void toggleFloor()}>
        {hasFloor ? t("meet.hosting.releaseFloor") : t("meet.hosting.giveFloor")}
      </button>
    )}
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

/**
 * The host's controls for the agent, in the call (AGH-102, AGH-175): appoint where one may, and once it hosts, take
 * over, let it host again and stop it, each disabled with the reason for whoever may not.
 */
export function HostingAgentControls({ call, agent, listening, me, refresh }: { call: string; agent?: HostingAgent; listening?: readonly ListeningState[]; me?: string; refresh(): void }) {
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
    {problem && <p className="mp-problem" role="alert">{problem}</p>}
  </section>;
}

/**
 * Before joining (AGH-102, AGH-111, AGH-190): who hosts with their agent, whether an agent is already listening (and
 * taking notes) to everyone, any invitees sending their attending agent, a host card to appoint their hosting agent,
 * and for invited members a "Send my agent" card with optional prepared update.
 */
export function LobbyAgent({ meeting, host, listening, meetingView, refreshMeeting }: {
  meeting: string; host: { id: string; name: string }; listening?: readonly ListeningState[];
  meetingView?: MeetingView; refreshMeeting?: () => void;
}) {
  const t = useT();
  const refusal = useRefusal();
  const session = useSession();
  const me = session?.principal?.user.id;
  const isGuest = session?.principal?.workspace?.role === "guest";
  const { agent, refresh } = useHostingAgent({ meeting });
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const myPlan = meetingView?.attendingAgents?.find((entry) => entry.person === me && entry.enabled);
  const [updateText, setUpdateText] = useState(myPlan?.update ?? "");
  useEffect(() => {
    if (myPlan?.update !== undefined) setUpdateText(myPlan.update);
  }, [myPlan?.update]);
  useLiveEvents([MEET_EVENTS.attendeeAgentChanged], () => { refresh(); refreshMeeting?.(); });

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

  const plannedAttending = meetingView?.attendingAgents?.filter((entry) => entry.enabled) ?? [];
  const plannedNotice = plannedAttending.length > 0 && <div className="mg-attending-list" data-testid="lobby-planned-attending">
    <span className="mg-attending-heading">{t("meet.attend.plannedHeading")}</span>
    <ul>{plannedAttending.map((entry) => <li key={entry.person}><AgentMark/><span>{entry.label ?? entry.agentName ?? entry.personName ?? entry.person}</span></li>)}</ul>
  </div>;

  const act = async (work: () => Promise<unknown>) => {
    setProblem(undefined); setBusy(true);
    try { await work(); refresh(); refreshMeeting?.(); } catch (error) { setProblem(errorText(error)); } finally { setBusy(false); }
  };

  const canOfferAttend = Boolean(meetingView && meetingView.you !== "host" && (meetingView.you === "invited" || meetingView.you === "cohost" || isGuest));
  const attendDisabledReason = isGuest
    ? t("meet.attend.guestDisabled")
    : meetingView?.allowAttendingAgents === false
      ? t("meet.attend.hostDisabled")
      : undefined;

  const saveAttendPlan = (formEvent: FormEvent) => {
    formEvent.preventDefault();
    void act(() => callCapability("meet.attendee.agent.set", { meeting, enabled: true, update: updateText }));
  };

  const attendCard = canOfferAttend && <div className="mg-attend-card" data-testid="lobby-attend-card">
    <div className="mg-attend-head">
      <AgentMark/>
      <span className="mg-agent-text">
        <strong>{t("meet.attend.lobbyTitle")}</strong>
        <small>{attendDisabledReason ?? t("meet.attend.lobbyLine")}</small>
      </span>
      {myPlan
        ? <button type="button" className="mg-agent-undo" disabled={busy} onClick={() => void act(() => callCapability("meet.attendee.agent.set", { meeting, enabled: false }))}>{t("meet.attend.cancel")}</button>
        : <button type="button" className="mg-agent-start" data-testid="lobby-send-agent" disabled={busy || !!attendDisabledReason} title={attendDisabledReason}
            onClick={() => void act(() => callCapability("meet.attendee.agent.set", { meeting, enabled: true, ...(updateText.trim() ? { update: updateText } : {}) }))}>{t("meet.attend.send")}</button>}
    </div>
    {!attendDisabledReason && <form className="mg-attend-form" onSubmit={saveAttendPlan}>
      <label className="mg-attend-label">
        <span>{t("meet.attend.updateLabel")}</span>
        <textarea data-testid="lobby-agent-update" value={updateText} maxLength={1000} rows={2}
          placeholder={t("meet.attend.updatePlaceholder")} onChange={(event) => setUpdateText(event.target.value)}/>
      </label>
      {myPlan && <button type="submit" className="mg-agent-save" disabled={busy}>{t("meet.attend.save")}</button>}
    </form>}
    {problem && <span className="mp-problem" role="alert">{problem}</span>}
  </div>;

  if (!agent) return <>{listeningNotice}{plannedNotice}{attendCard}</>;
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
      {plannedNotice}
      {attendCard}
    </>;
  }
  if (!mine) return <>{listeningNotice}{plannedNotice}{attendCard}</>;
  const why = refusal(agent.appoint);
  return <>
    {listeningNotice}
    <div className="mg-agent-card">
      <AgentMark/>
      <span className="mg-agent-text"><strong>{t("meet.hosting.lobbyTitle")}</strong><small>{why ?? t("meet.hosting.lobbyLine")}</small></span>
      <button type="button" className="mg-agent-start" disabled={busy || !!why} title={why} onClick={() => void act(() => callCapability("meet.agent.appoint", { meeting }))}>{t("meet.hosting.lobbyAppoint")}</button>
      {problem && <span className="mp-problem" role="alert">{problem}</span>}
    </div>
    {plannedNotice}
  </>;
}
