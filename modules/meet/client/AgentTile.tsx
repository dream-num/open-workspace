import { useCallback, useEffect, useState } from "react";
import { appById } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { CirclePause, Play, StopCircle } from "@open-workspace/client-core/ui/icons";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import { firstFace, type FaceState } from "@open-workspace/core/agent-face";
import type { ParticipantView } from "@open-workspace/core/call";
import type { AgentState, MayAppoint } from "@open-workspace/core/call-agent";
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

export interface HostingAgent {
  delegation?: AgentDelegation;
  participant?: ParticipantView;
  state?: AgentState;
  waiting?: boolean;
  appoint?: MayAppoint;
}

/** The hosting agent of a call or a meeting, read again whenever `tick` changes or an appointment changes anywhere. */
export function useHostingAgent(which: { call?: string; meeting?: string } | undefined, tick?: unknown) {
  const [agent, setAgent] = useState<HostingAgent>();
  const call = which?.call, meeting = which?.meeting;
  const read = useCallback(() => {
    if (!call && !meeting) return;
    void callCapability<HostingAgent>("meet.agent.get", call ? { call } : { meeting }).then(setAgent, () => setAgent(undefined));
  }, [call, meeting]);
  useEffect(read, [read, tick]);
  useLiveEvents(["meet.agent.*"], read, read);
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

/** The agent's face, drawn from its definition; its initial where the face component is not installed. */
export function AgentFaceOf({ person, size, state, still }: { person: ParticipantView; size: number; state?: AgentState; still?: boolean }) {
  const Face = appById("copilot")?.AgentFace;
  if (!Face) return <Avatar name={person.user.name} size={size}/>;
  return <Face face={person.agent?.face ?? firstFace(person.user.id)} seed={person.user.id} label={person.user.name} size={size}
    state={faceStates[state ?? "idle"]} still={still || state === "held" || state === "blocked"}/>;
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

/** Why the caller cannot appoint, as the page says it. */
function useRefusal() {
  const t = useT();
  return (appoint: MayAppoint | undefined) => appoint && !appoint.allowed ? t(`meet.hosting.refusal.${appoint.reason ?? "not_host"}`) : undefined;
}

/**
 * The host's controls for the agent, in the call (AGH-102, AGH-175): appoint where one may, and once it hosts, take
 * over, let it host again and stop it, each disabled with the reason for whoever may not.
 */
export function HostingAgentControls({ call, agent, me, refresh }: { call: string; agent?: HostingAgent; me?: string; refresh(): void }) {
  const t = useT();
  const said = useAgentStateText();
  const refusal = useRefusal();
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  // Read afresh whenever the controls open: what the organization allows changes without the call changing.
  useEffect(() => { refresh(); }, [refresh]);
  const act = async (work: () => Promise<unknown>) => {
    setProblem(undefined); setBusy(true);
    try { await work(); refresh(); } catch (error) { setProblem(errorText(error)); } finally { setBusy(false); }
  };
  const person = agent?.participant;
  const held = agent?.state === "held";
  const why = refusal(agent?.appoint);
  const notAppointer = agent?.delegation && agent.delegation.appointedBy !== me ? t("meet.hosting.onlyAppointer") : undefined;
  return <section className="mh-controls" aria-labelledby="mh-title">
    <h3 id="mh-title">{t("meet.hosting.title")}</h3>
    {person && agent?.delegation ? <>
      <div className="mp-person mp-agent">
        <AgentFaceOf person={person} size={32} state={agent.state} still/>
        <span><span className="mp-agent-name">{person.user.name}<AgentMark/></span>
          <small>{said(agent.state, person.endpoints.some((endpoint) => endpoint.state === "reconnecting" || endpoint.state === "joining"))}</small></span>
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
 * Before joining (AGH-102): who hosts with their agent, said to everyone the meeting names; and for its host, a card
 * to appoint their own agent, after Google Meet's lobby card for Gemini's notes.
 */
export function LobbyAgent({ meeting, host }: { meeting: string; host: { id: string; name: string } }) {
  const t = useT();
  const refusal = useRefusal();
  const { agent, refresh } = useHostingAgent({ meeting });
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  if (!agent) return null;
  const act = async (work: () => Promise<unknown>) => {
    setProblem(undefined); setBusy(true);
    try { await work(); refresh(); } catch (error) { setProblem(errorText(error)); } finally { setBusy(false); }
  };
  const mine = agent.appoint?.reason !== "not_host" && agent.appoint?.reason !== "not_meeting" && agent.appoint?.reason !== "agent";
  if (agent.delegation || agent.waiting) {
    const name = agent.participant?.user.name;
    return <div className="mg-agent" role="status"><AgentMark/>
      <span>{name ? t("meet.hosting.lobbyHosting", { name }) : t("meet.hosting.lobbyWaiting", { host: host.name })}</span>
      {agent.waiting && mine && <button type="button" className="mg-agent-undo" disabled={busy} onClick={() => void act(() => callCapability("meet.agent.stop", { meeting }))}>{t("meet.hosting.cancel")}</button>}
      {problem && <span role="alert">{problem}</span>}
    </div>;
  }
  if (!mine) return null;
  const why = refusal(agent.appoint);
  return <div className="mg-agent-card">
    <AgentMark/>
    <span className="mg-agent-text"><strong>{t("meet.hosting.lobbyTitle")}</strong><small>{why ?? t("meet.hosting.lobbyLine")}</small></span>
    <button type="button" className="mg-agent-start" disabled={busy || !!why} title={why} onClick={() => void act(() => callCapability("meet.agent.appoint", { meeting }))}>{t("meet.hosting.lobbyAppoint")}</button>
    {problem && <span className="mp-problem" role="alert">{problem}</span>}
  </div>;
}
