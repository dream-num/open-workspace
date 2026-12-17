import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { AgentAvatar } from "@open-workspace/client-core/AgentAvatar";
import { appById } from "@open-workspace/client-core/apps";
import { useBrand } from "@open-workspace/client-core/brand";
import { callCapability, capabilityAvailability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { Building, ChevronDown, ChevronUp, CirclePause, Play, StopCircle, Users } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { AgentDelegation, DelegationLists, ListedRuling } from "@open-workspace/core/agent-delegation";
import { firstFace, type AgentFace, type AgentOwnerBadge, type FaceState } from "@open-workspace/core/agent-face";
import type { ListeningState, ParticipantView } from "@open-workspace/core/call";
import type { AgentState, CallActPolicy, CallAgentAdmitRule, CallAgentFloor, CallAgentSettings, CallAgentSummary, CallHostActNotice, CallPendingConfirmation, MayAppoint } from "@open-workspace/core/call-agent";
import { PLACE_MEMORY_TEXT_MAX, type PlaceMemoryCategory, type PlaceMemoryEntry } from "@open-workspace/core/place-memory";
import { ROLE_INSTRUCTIONS_LIMIT, type ActivitySkillRef, type RoleSkillSummary } from "@open-workspace/core/skills";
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
  const availability = await capabilityAvailability(LISTEN_SET);
  return availability?.state === "ready" ? undefined : availability?.state === "not_configured" ? "" : availability?.reason ?? "";
}

export interface HostingAgent {
  delegation?: AgentDelegation;
  participant?: ParticipantView;
  state?: AgentState;
  listening?: ListeningState[];
  agents?: CallAgentSummary[];
  floor?: CallAgentFloor;
  settings?: CallAgentSettings;
  skill?: ActivitySkillRef;
  availableSkills?: RoleSkillSummary[];
  waiting?: boolean;
  appoint?: MayAppoint;
  pending?: CallPendingConfirmation[];
  activity?: CallHostActNotice[];
  actPolicies?: CallActPolicy[];
}

/** The hosting agent of a call or a meeting, read again whenever `tick` changes or an appointment, request or listening state changes. */
export function useHostingAgent(which: { call?: string; meeting?: string } | undefined, tick?: unknown) {
  const [agent, setAgent] = useState<HostingAgent>();
  const call = which?.call, meeting = which?.meeting;
  const read = useCallback(() => {
    if (!call && !meeting) return;
    void callCapability<HostingAgent>("meet.agent.get", call ? { call } : { meeting }).then(setAgent, () => setAgent(undefined));
  }, [call, meeting]);
  useEffect(read, [read, tick]);
  useLiveEvents(["meet.agent.*", "meet.listening.*", "workspace.request.*"], read, read);
  const t = useT();
  const localized = useMemo(() => {
    const person = agent?.participant;
    const owner = person?.agent?.forName;
    const identity = agent?.delegation?.agent;
    if (!person || !owner || !identity || person.user.id !== identity.id) return agent;
    const name = t("meet.hosting.owner", { name: identity.name, owner });
    return { ...agent, participant: { ...person, user: { ...person.user, name } } };
  }, [agent, t]);
  return { agent: localized, refresh: read };
}

/** The face of a state, as the copilot's face component draws it. */
const faceStates: Record<AgentState, FaceState> = {
  idle: "idle", listening: "working", thinking: "thinking", speaking: "working", presenting: "working", waiting: "waiting", held: "idle", blocked: "blocked",
};

/** The "AI" mark: beside an agent's name wherever it is shown (AGH-100, WSA-031, BP65 W.1). */
export function AgentMark() {
  const t = useT();
  return <span className="mh-mark" data-testid="ai-disclosure-badge" title={t("meet.hosting.markTitle")} aria-label={t("meet.hosting.markTitle")}>{t("meet.hosting.mark")}</span>;
}

/** The agent's face from an explicit face/id/name, for notices before joining or in the stage bar. */
function FaceByMeta({ id, name, face, size, state, still }: { id: string; name: string; face?: AgentFace; size: number; state?: AgentState; still?: boolean }) {
  const Face = appById("copilot")?.AgentFace;
  if (!Face) return <Avatar name={name} size={size}/>;
  return <Face face={face ?? firstFace(id)} seed={id} label={name} size={size}
    state={faceStates[state ?? "idle"]} still={still || state === "held" || state === "blocked"}/>;
}

/** Resolves the owner badge for an agent participant in Meet (AGV1). */
function ownerBadgeOf(person: ParticipantView): AgentOwnerBadge | undefined {
  const agent = person.agent;
  if (!agent) return undefined;
  if (agent.organizationAgent) return { kind: "organization" };
  return {
    kind: "person",
    id: agent.of,
    ...(agent.forName ? { name: agent.forName } : {}),
    ...(agent.ownerPicture ? { picture: agent.ownerPicture } : {}),
    ...(agent.ownerState ? { state: agent.ownerState } : {}),
  };
}

/** The agent's face, drawn from its definition; uses composite AgentAvatar at <= 40px and standalone face on large stage tiles. */
export function AgentFaceOf({ person, size, state, still }: { person: ParticipantView; size: number; state?: AgentState; still?: boolean }) {
  const owner = ownerBadgeOf(person);
  if (size <= 40 && owner) {
    return (
      <AgentAvatar
        agentId={person.user.id}
        agentName={person.user.name}
        face={person.agent?.face}
        size={size}
        state={faceStates[state ?? "idle"]}
        still={Boolean(still || state === "held" || state === "blocked")}
        owner={owner}
      />
    );
  }
  return <FaceByMeta id={person.user.id} name={person.user.name} face={person.agent?.face} size={size} state={state} still={still}/>;
}

/** Circular owner/organization avatar badge overlaid on the corner of Meet's large 64px/96px stage tile face (AGV1). */
function StageOwnerBadge({ person, phone }: { person: ParticipantView; phone: boolean }) {
  const brand = useBrand();
  const session = useSession();
  const agent = person.agent;
  if (!agent) return null;
  const isOrg = Boolean(agent.organizationAgent);
  const ownerState = agent.ownerState ?? "active";
  const erased = !isOrg && ownerState === "erased";
  const departed = !isOrg && (ownerState === "departed" || erased);
  const ownerName = isOrg
    ? (brand?.name?.trim() || session?.principal?.workspace?.name?.trim() || undefined)
    : (erased ? undefined : (agent.forName?.trim() || undefined));
  const ownerImage = isOrg ? (brand?.mark?.url || undefined) : (erased ? undefined : (agent.ownerPicture || undefined));
  const initial = ownerName ? ([...ownerName][0] ?? "?").toUpperCase() : "?";
  const badgeSize = phone ? 22 : 28;
  const classes = [
    "mc-agent-owner-badge",
    isOrg ? "mc-agent-owner-org" : "",
    departed ? "mc-agent-owner-departed" : "",
  ].filter(Boolean).join(" ");
  return (
    <span
      className={classes}
      style={{ width: badgeSize, height: badgeSize, fontSize: Math.max(10, Math.round(badgeSize * 0.44)) }}
      data-testid="agent-tile-owner-avatar"
      data-owner-kind={isOrg ? "organization" : "person"}
      data-owner-state={ownerState}
      aria-hidden="true"
    >
      {ownerImage ? (
        <img src={ownerImage} alt="" width={badgeSize} height={badgeSize} draggable={false}/>
      ) : erased ? (
        <Users size={Math.max(12, Math.round(badgeSize * 0.54))}/>
      ) : isOrg && !ownerName ? (
        <Building size={Math.max(12, Math.round(badgeSize * 0.54))}/>
      ) : (
        initial
      )}
    </span>
  );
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
    <div className="mc-agent-face">
      <AgentFaceOf person={person} size={phone ? 64 : 96} state={state} still={reconnecting}/>
      <StageOwnerBadge person={person} phone={phone}/>
    </div>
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
  return <li className="mp-person mp-agent" data-kind="agent" data-ai-participant="true" data-agent-role={agentRole}>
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
  if (!agent?.participant || !agent.delegation || agent.state === "held") return null;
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
      {person?.agent
        ? <AgentFaceOf person={person} size={24} state="listening"/>
        : <FaceByMeta id={person?.user.id ?? entry.participant} name={name ?? t("meet.hosting.mark")} face={face} size={24} state="listening"/>}
      <AgentMark/>
      <span>{text}</span>
    </div>;
  })}</>;
}

/** Formats an agent-attributed host-act notice in the reader's language (AGH-173, AGH-176). */
export function formatHostAct(t: ReturnType<typeof useT>, act: CallHostActNotice, me?: string): string {
  const agent = act.agent.name;
  const target = act.target?.name ?? act.target?.user ?? "";
  if (act.action === "mute" && act.recipient && act.recipient === me) {
    return act.reason
      ? t("meet.hosting.act.mutedYouReason", { agent, reason: act.reason })
      : t("meet.hosting.act.mutedYou", { agent });
  }
  if (act.action === "mute") return t("meet.hosting.act.muted", { agent, target });
  if (act.action === "restrict") return t("meet.hosting.act.restricted", { agent, target });
  if (act.action === "admit") return t("meet.hosting.act.admitted", { agent, target });
  if (act.action === "remove") return t("meet.hosting.act.removed", { agent, target });
  if (act.action === "end") return t("meet.hosting.act.ended", { agent });
  if (act.action === "lock") return t("meet.hosting.act.locked", { agent });
  if (act.action === "unlock") return t("meet.hosting.act.unlocked", { agent });
  if (act.action === "lower_hand") return t("meet.hosting.act.loweredHand", { agent, target });
  if (act.action === "recording_start") return t("meet.hosting.act.recordingStart", { agent });
  if (act.action === "recording_stop") return t("meet.hosting.act.recordingStop", { agent });
  if (act.action === "attendance") return t("meet.hosting.act.attendance", { agent });
  return t("meet.hosting.act.generic", { agent, capability: act.capability });
}

/**
 * In-call confirmation banner for pending host-control acts asked by the appointed agent (MA8; AGH-171, HAT-56, HAT-58, HAT-59).
 * Only shown to the appointer who may decide the request.
 */
export function PendingHostConfirmations({ agent, refresh }: { agent?: HostingAgent; refresh(): void }) {
  const t = useT();
  const [busyId, setBusyId] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const pending = agent?.pending;
  if (!pending?.length) return null;
  const decide = async (id: string, decision: "approve" | "decline") => {
    setBusyId(id);
    setProblem(undefined);
    try {
      await callCapability("workspace.request.decide", { id, decision });
      refresh();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusyId(undefined);
    }
  };
  return <div className="mc-confirm-stack" role="region" aria-label={t("meet.hosting.confirmRegion")}>
    {pending.map((item) => <div key={item.id} className="mc-confirm-card" data-testid="agent-confirmation-card" data-request={item.id}>
      <div className="mc-confirm-head">
        <AgentMark/>
        <strong>{t("meet.hosting.confirmTitle", { name: agent?.participant?.user.name ?? t("meet.hosting.mark") })}</strong>
      </div>
      <p className="mc-confirm-body">{item.message}</p>
      <div className="mc-confirm-actions">
        <button type="button" className="mc-confirm-approve" disabled={busyId === item.id} onClick={() => void decide(item.id, "approve")}>{t("meet.hosting.confirmApprove")}</button>
        <button type="button" className="mc-confirm-decline" disabled={busyId === item.id} onClick={() => void decide(item.id, "decline")}>{t("meet.hosting.confirmDecline")}</button>
      </div>
    </div>)}
    {problem && <p className="mp-problem" role="alert">{problem}</p>}
  </div>;
}

/**
 * Live toast banner for agent-attributed host acts (AGH-173, AGH-176, HAT-57, HAT-60).
 * Shows the most recent notice not dismissed by this user.
 */
export function AgentHostActBanner({ activity, me }: { activity?: readonly CallHostActNotice[]; me?: string }) {
  const t = useT();
  const [dismissed, setDismissed] = useState<string>();
  const latest = activity?.at(-1);
  if (!latest || latest.id === dismissed) return null;
  return <div className="mc-banner mc-act-notice" data-testid="agent-act-notice" data-action={latest.action} role="status" aria-live="polite">
    <AgentMark/>
    <span>{formatHostAct(t, latest, me)}</span>
    <button type="button" className="mc-act-dismiss" onClick={() => setDismissed(latest.id)}>{t("meet.hosting.dismiss")}</button>
  </div>;
}

const CONFIGURABLE_HOST_ACTS: readonly { capability: string; labelKey: string }[] = [
  { capability: "rtc.participant.remove", labelKey: "meet.hosting.perm.remove" },
  { capability: "rtc.call.end", labelKey: "meet.hosting.perm.endCall" },
  { capability: "recording.recording.start", labelKey: "meet.hosting.perm.record" },
  { capability: "rtc.call.update", labelKey: "meet.hosting.perm.lock" },
];

function rulingOf(delegation: AgentDelegation, capability: string): ListedRuling {
  if (delegation.never.includes(capability)) return "never";
  if (delegation.ask.includes(capability)) return "ask";
  return delegation.free.includes(capability) ? "free" : "ask";
}

function moveCapability(delegation: AgentDelegation, capability: string, next: ListedRuling): DelegationLists {
  const free = delegation.free.filter((id) => id !== capability);
  const ask = delegation.ask.filter((id) => id !== capability);
  const never = delegation.never.filter((id) => id !== capability);
  if (next === "free") free.push(capability);
  else if (next === "ask") ask.push(capability);
  else never.push(capability);
  return { free, ask, never };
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
      <SelectControl aria-label={t("meet.seriesMemory.categoryLabel")} value={editing.category} disabled={busy}
        onChange={(event) => setEditing({ ...editing, category: event.target.value as PlaceMemoryCategory })}>
        {seriesMemoryCategories.map((cat) => <option key={cat} value={cat}>{t(`meet.seriesMemory.category.${cat}`)}</option>)}
      </SelectControl>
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
      <SelectControl aria-label={t("meet.seriesMemory.categoryLabel")} value={category} disabled={busy}
        onChange={(event) => setCategory(event.target.value as PlaceMemoryCategory)}>
        {seriesMemoryCategories.map((cat) => <option key={cat} value={cat}>{t(`meet.seriesMemory.category.${cat}`)}</option>)}
      </SelectControl>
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
 * The host's controls for the agent, in the call (AGH-102, AGH-171, AGH-175): appoint where one may, and once it hosts,
 * configure host-control permissions and admission rules, take over, let it host again and stop it, and review its activity.
 */
export function HostingAgentControls({ call, meeting, agent, listening, me, refresh }: { call: string; meeting?: string; agent?: HostingAgent; listening?: readonly ListeningState[]; me?: string; refresh(): void }) {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const said = useAgentStateText();
  const refusal = useRefusal();
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [hearWhy, setHearWhy] = useState<string>();
  const [chosenSkill, setChosenSkill] = useState("");
  const [extraInstructions, setExtraInstructions] = useState("");
  const [skillSaved, setSkillSaved] = useState(false);
  // Read afresh whenever the controls open: what the organization allows changes without the call changing.
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    setChosenSkill(agent?.settings?.skill ?? "");
    setExtraInstructions(agent?.settings?.instructions ?? "");
  }, [agent?.settings?.skill, agent?.settings?.instructions]);
  useEffect(() => {
    let active = true;
    void listeningAvailability().then((reason) => { if (active) setHearWhy(reason === undefined ? undefined : reason || tRef.current("meet.hosting.hearUnavailable")); }, () => undefined);
    return () => { active = false; };
  }, [call]);
  const act = async (work: () => Promise<unknown>) => {
    setProblem(undefined); setSkillSaved(false); setBusy(true);
    try { await work(); refresh(); } catch (error) { setProblem(errorText(error)); } finally { setBusy(false); }
  };
  const person = agent?.participant;
  const held = agent?.state === "held";
  const why = refusal(agent?.appoint);
  const notAppointer = agent?.delegation && agent.delegation.appointedBy !== me ? t("meet.hosting.onlyAppointer") : undefined;
  const activeListening = listening ?? agent?.listening ?? [];
  const isListening = Boolean(person && activeListening.some((entry) => entry.participant === person.id));
  const notesOn = Boolean(agent?.settings?.notes);
  const admitRule: CallAgentAdmitRule = { invited: true, organization: true, ...agent?.settings?.admitRule };
  const attendanceOn = Boolean(agent?.settings?.attendance);
  const listenDisabledReason = agent?.delegation && agent.delegation.appointedBy !== me ? t("meet.hosting.onlyHostListen") : (!isListening ? hearWhy : undefined);
  const updateAdmitRule = (patch: Partial<CallAgentAdmitRule>) =>
    void act(() => callCapability("meet.agent.update", { call, revision: agent!.delegation!.revision, admitRule: { ...admitRule, ...patch } }));
  const availableSkills = agent?.availableSkills ?? [];
  const skillChanged = chosenSkill !== (agent?.settings?.skill ?? "") || extraInstructions !== (agent?.settings?.instructions ?? "");
  return <section className="mh-controls" aria-labelledby="mh-title">
    <h3 id="mh-title">{t("meet.hosting.title")}</h3>
    {person && agent?.delegation ? <>
      <div className="mh-host-agent" data-held={held}>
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
      </div>
      {agent.skill && <details className="mh-skill">
        <summary className="mh-skill-active">
          <span>{t("meet.hosting.skillLabel")}</span>
          <strong>{agent.skill.name}</strong>
          <small>{agent.skill.source === "organization" ? t("meet.hosting.skillOrg") : t("meet.hosting.skillShipped")}</small>
          <ChevronDown size={18}/>
        </summary>
        {!notAppointer && <>
          {availableSkills.length > 0 && <label className="mh-field">
            <span>{t("meet.hosting.skillChoose")}</span>
            <SelectControl aria-label={t("meet.hosting.skillChoose")} value={chosenSkill} disabled={busy}
              onChange={(event) => { setChosenSkill(event.target.value); setSkillSaved(false); }}>
              <option value="">{t("meet.hosting.skillDefault")}</option>
              {availableSkills.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}{entry.isDefault ? ` (${t("meet.hosting.skillDefaultTag")})` : ""}</option>)}
            </SelectControl>
          </label>}
          <label className="mh-field">
            <span>{t("meet.hosting.instructionsLabel")}</span>
            <textarea rows={2} maxLength={ROLE_INSTRUCTIONS_LIMIT} value={extraInstructions} disabled={busy}
              aria-label={t("meet.hosting.instructionsLabel")} placeholder={t("meet.hosting.instructionsPlaceholder")}
              onChange={(event) => { setExtraInstructions(event.target.value); setSkillSaved(false); }}/>
          </label>
          <p className="mh-hint">{t("meet.hosting.skillSecurityHint")}</p>
          <button type="button" className="mh-action" disabled={busy || !skillChanged}
            onClick={() => void act(async () => {
              await callCapability("meet.agent.update", {
                call, revision: agent.delegation!.revision, skill: chosenSkill, instructions: extraInstructions,
              });
              setSkillSaved(true);
            })}>{t("meet.hosting.skillSave")}</button>
          {skillSaved && <p className="mh-hint" role="status">{t("meet.hosting.skillSaved")}</p>}
        </>}
      </details>}
      <div className="mh-perms">
        <h4>{t("meet.hosting.perm.title")}</h4>
        {CONFIGURABLE_HOST_ACTS.map(({ capability: cap, labelKey }) => {
          const policyCeiling = agent.actPolicies?.find((entry) => entry.capability === cap);
          const forbiddenByOrg = policyCeiling?.most === "never";
          const askOnlyByOrg = policyCeiling?.most === "ask";
          const value = forbiddenByOrg ? "never" : rulingOf(agent.delegation!, cap);
          const disabledReason = forbiddenByOrg ? t("meet.hosting.perm.forbiddenByOrg") : notAppointer;
          return <label key={cap} className="mh-perm-row" title={disabledReason}>
            <span>{t(labelKey)}</span>
            <SelectControl aria-label={t(labelKey)} value={value} disabled={busy || !!disabledReason}
              onChange={(event) => void act(() => callCapability("meet.agent.update", { call, revision: agent.delegation!.revision, lists: moveCapability(agent.delegation!, cap, event.target.value as ListedRuling) }))}>
              <option value="free" disabled={askOnlyByOrg || forbiddenByOrg}>{t("meet.hosting.perm.free")}</option>
              <option value="ask" disabled={forbiddenByOrg}>{t("meet.hosting.perm.ask")}</option>
              <option value="never">{t("meet.hosting.perm.never")}</option>
            </SelectControl>
          </label>;
        })}
        <label className="mh-toggle" title={notAppointer}>
          <span>{t("meet.hosting.admitInvited")}</span>
          <input type="checkbox" role="switch" checked={admitRule.invited !== false} disabled={busy || !!notAppointer}
            aria-label={t("meet.hosting.admitInvited")}
            onChange={(event) => updateAdmitRule({ invited: event.target.checked })}/>
        </label>
        <label className="mh-toggle" title={notAppointer}>
          <span>{t("meet.hosting.admitOrg")}</span>
          <input type="checkbox" role="switch" checked={admitRule.organization !== false} disabled={busy || !!notAppointer}
            aria-label={t("meet.hosting.admitOrg")}
            onChange={(event) => updateAdmitRule({ organization: event.target.checked })}/>
        </label>
        <label className="mh-toggle" title={notAppointer}>
          <span>{t("meet.hosting.attendanceLabel")}</span>
          <input type="checkbox" role="switch" checked={attendanceOn} disabled={busy || !!notAppointer}
            aria-label={t("meet.hosting.attendanceLabel")}
            onChange={(event) => void act(() => callCapability("meet.agent.update", { call, revision: agent.delegation!.revision, attendance: event.target.checked }))}/>
        </label>
      </div>
      {agent.activity && agent.activity.length > 0 && <div className="mh-activity" data-testid="agent-activity-list">
        <h4>{t("meet.hosting.activityTitle")}</h4>
        <ul>{agent.activity.map((entry) => <li key={entry.id}>{formatHostAct(t, entry, me)}</li>)}</ul>
      </div>}
    </> : <>
      <p>{t("meet.hosting.explain")}</p>
      {!why && availableSkills.length > 0 && <label className="mh-field">
        <span>{t("meet.hosting.skillChoose")}</span>
        <SelectControl aria-label={t("meet.hosting.skillChoose")} value={chosenSkill} disabled={busy}
          onChange={(event) => setChosenSkill(event.target.value)}>
          <option value="">{t("meet.hosting.skillDefault")}</option>
          {availableSkills.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}{entry.isDefault ? ` (${t("meet.hosting.skillDefaultTag")})` : ""}</option>)}
        </SelectControl>
      </label>}
      <button type="button" className="mh-appoint" disabled={busy || !!why} title={why}
        onClick={() => void act(() => callCapability("meet.agent.appoint", { call, ...(chosenSkill ? { skill: chosenSkill } : {}) }))}>{t("meet.hosting.appoint")}</button>
      {why && <p className="mh-why">{why}</p>}
    </>}
    {meeting && <SeriesMemorySection meeting={meeting} canManage/>}
    {problem && <p className="mp-problem" role="alert">{problem}</p>}
  </section>;
}

/** Keep active listening and note-taking visible at the point of admission (AGH-111). */
export function LobbyListening({ agent, listening }: { agent?: HostingAgent; listening?: readonly ListeningState[] }) {
  const t = useT();
  const activeListening = agent?.listening?.length ? agent.listening : (listening ?? []);
  return <>{activeListening.map((entry) => {
    const name = agent?.participant?.id === entry.participant ? agent.participant.user.name : entry.name;
    const face = agent?.participant?.id === entry.participant ? agent.participant.agent?.face : entry.face;
    const text = name
      ? t(entry.notes ? "meet.hosting.listeningNotes" : "meet.hosting.listening", { name })
      : t(entry.notes ? "meet.hosting.listeningNotesDefault" : "meet.hosting.listeningDefault");
    const participant = agent?.participant?.id === entry.participant ? agent.participant : undefined;
    return <div key={entry.participant} className="mg-listening" data-testid="lobby-listening-notice" data-notes={entry.notes ? "true" : "false"} role="status">
      {participant?.agent
        ? <AgentFaceOf person={participant} size={24} state="listening"/>
        : <FaceByMeta id={agent?.participant?.user.id ?? entry.participant} name={name ?? t("meet.hosting.mark")} face={face} size={24} state="listening"/>}
      <AgentMark/>
      <span>{text}</span>
    </div>;
  })}</>;
}

/** Optional host and attendee actions live below the preview and outside the join form (AGH-102, AGH-190). */
export function LobbyAgent({ meetingView, agent, refresh, refreshMeeting }: {
  meetingView: MeetingView; agent?: HostingAgent; refresh(): void; refreshMeeting?: () => void;
}) {
  const { id: meeting, host } = meetingView;
  const t = useT();
  const refusal = useRefusal();
  const session = useSession();
  const me = session?.principal?.user.id;
  const isGuest = session?.principal?.workspace?.role === "guest";
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const myPlan = meetingView.attendingAgents?.find((entry) => entry.person === me && entry.enabled);
  const [updateText, setUpdateText] = useState(myPlan?.update ?? "");
  const [editingUpdate, setEditingUpdate] = useState(Boolean(myPlan?.update));
  useEffect(() => {
    if (myPlan?.update !== undefined) setUpdateText(myPlan.update);
  }, [myPlan?.update]);
  useLiveEvents([MEET_EVENTS.attendeeAgentChanged], () => { refresh(); refreshMeeting?.(); });

  const plannedAttending = meetingView.attendingAgents?.filter((entry) => entry.enabled) ?? [];
  const plannedNotice = plannedAttending.length > 0 && <div className="mg-attending-list" data-testid="lobby-planned-attending">
    <span className="mg-attending-heading">{t("meet.attend.plannedHeading")}</span>
    <ul>{plannedAttending.map((entry) => <li key={entry.person}><AgentMark/><span>{entry.label ?? entry.agentName ?? entry.personName ?? entry.person}</span></li>)}</ul>
  </div>;

  const act = async (work: () => Promise<unknown>) => {
    setProblem(undefined); setBusy(true);
    try { await work(); refresh(); refreshMeeting?.(); } catch (error) { setProblem(errorText(error)); } finally { setBusy(false); }
  };

  const canOfferAttend = meetingView.you !== "host" && (meetingView.you === "invited" || meetingView.you === "cohost" || isGuest);
  const attendDisabledReason = isGuest
    ? t("meet.attend.guestDisabled")
    : meetingView.allowAttendingAgents === false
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
      {!attendDisabledReason && <button type="button" className="mg-disclosure" aria-expanded={editingUpdate}
        aria-controls="mg-attend-update" onClick={() => setEditingUpdate(!editingUpdate)}>
        {t("meet.attend.updateLabel")}{editingUpdate ? <ChevronUp size={20}/> : <ChevronDown size={20}/>}
      </button>}
    </div>
    {!attendDisabledReason && <form id="mg-attend-update" className="mg-attend-form" hidden={!editingUpdate} onSubmit={saveAttendPlan}>
      <label className="mg-attend-label">
        <span className="sr-only">{t("meet.attend.updateLabel")}</span>
        <textarea data-testid="lobby-agent-update" value={updateText} maxLength={1000} rows={2}
          placeholder={t("meet.attend.updatePlaceholder")} onChange={(event) => setUpdateText(event.target.value)}/>
      </label>
      {myPlan && <button type="submit" className="mg-agent-save" disabled={busy}>{t("meet.attend.save")}</button>}
    </form>}
    {problem && <span className="mp-problem" role="alert">{problem}</span>}
  </div>;

  if (!agent) return <>{plannedNotice}{attendCard}</>;
  const mine = agent.appoint?.reason !== "not_host" && agent.appoint?.reason !== "not_meeting" && agent.appoint?.reason !== "agent";
  if (agent.delegation || agent.waiting) {
    const name = agent.participant?.user.name;
    return <>
      <div className="mg-agent" role="status"><AgentMark/>
        <span>{name ? t("meet.hosting.lobbyHosting", { name }) : t("meet.hosting.lobbyWaiting", { host: host.name })}</span>
        {agent.waiting && mine && <button type="button" className="mg-agent-undo" disabled={busy} onClick={() => void act(() => callCapability("meet.agent.stop", { meeting }))}>{t("meet.hosting.cancel")}</button>}
        {problem && <span role="alert">{problem}</span>}
      </div>
      {plannedNotice}
      {attendCard}
    </>;
  }
  if (!mine) return <>{plannedNotice}{attendCard}</>;
  const why = refusal(agent.appoint);
  return <>
    <div className="mg-agent-card">
      <AgentMark/>
      <span className="mg-agent-text"><strong>{t("meet.hosting.lobbyTitle")}</strong><small>{why ?? t("meet.hosting.lobbyLine")}</small></span>
      <button type="button" className="mg-agent-start" disabled={busy || !!why} title={why} onClick={() => void act(() => callCapability("meet.agent.appoint", { meeting }))}>{t("meet.hosting.lobbyAppoint")}</button>
      {problem && <span className="mp-problem" role="alert">{problem}</span>}
    </div>
    {plannedNotice}
  </>;
}
