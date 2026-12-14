import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { AgentParticipant, CallAgentRole, CallView, ListeningState, ParticipantView } from "@open-workspace/core/call";
import type { AgendaActionItem, AgendaDecision, ParkedItem } from "@open-workspace/core/call-agenda";
import type { AgentBlock, AgentState, AttendeeLeaveReason, AttendeeNoteKind, AttendeeNotesView, CallAgentFloor, CallAgentStage, CallAnswerStatus, CallOpenQuestion, CallSourceCitation, Caption, CaptionTranslation, LiveTranscriptSource, SpokenInterpretation } from "@open-workspace/core/call-agent";
import type { CallTranslationPreference } from "@open-workspace/core/call-translation";
import type { MeetingAutoCapture } from "@open-workspace/core/call-management";
import type { VoiceFormat } from "@open-workspace/core/call-voice-service";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResourceRef } from "@open-workspace/core/resource";
import { token } from "./module.ts";

/*
 * A call's agent and its voice session, as the modules that have a part in them reach each other (MA1 to MA3;
 * requirements-agent-host, AGH-100 to AGH-125; docs/design/agent-host.md, sections 2 and 4). RTC keeps the agent's
 * participant and endpoint, and holds one voice session per call that is heard or spoken into, in one worker process
 * under a fenced lease, with the stream to the call voice service. Meet keeps the appointment and offers its
 * capabilities; the transcription module turns what is heard into captions; Copilot runs the agent on the captions.
 * None imports another, and inside the holding no audio or text crosses a machine between them.
 *
 * - RTC never calls a model, and Copilot never touches audio: it reads captions and says text through
 *   `meet.agent.say`, a capability like its other acts.
 * - A session is handed to its parts when its lease is taken and aborted when it is lost, hearing and speech both end,
 *   or the call does. What a part writes about the call goes through the session, which names its fence, so that a
 *   holder that was replaced writes nothing.
 * - No part names a media object, an address or a key: audio comes by participant and goes back as an utterance.
 * - A hold and a stop need no worker (AGH-004, AGH-302): the process that makes one clears the voice and, for a stop,
 *   closes the agent's endpoint at the media service itself. The holder reads the delegation and the hold again at
 *   every renewal of its lease, the call voice service falls silent when its stream ends, and the media service ends
 *   the agent's endpoint when its short lease is not renewed. Each alone lands within five seconds.
 * - What an agent has in a call is named by its delegation, not by the call: a hosting agent and an attending one
 *   each have a participant, a state and a voice of their own, and only the hosting one's voice is played unasked
 *   (AGH-025, AGH-192).
 */

/** The agent's place in a call, which Meet asks of RTC when an appointment starts, changes and ends (MA1). */
export interface CallAgents {
  /**
   * Makes the agent a participant of the call with an endpoint the server holds, in the role its delegation gives it,
   * a co-host for a hosting agent (AGH-100, AGH-103, AGH-104), or answers the one it has. The appointer was checked by
   * the caller. Refused where the call has no media service or no call voice service, with the reason (AGH-105).
   */
  join(context: ExecutionContext, call: string, delegation: AgentDelegation, agent: AgentParticipant & { id: string; name: string }): Promise<ParticipantView>;
  /**
   * Ends the agent's part in the call, in the calling process: its participant and endpoint are closed at the media
   * service at once (`endpoint.close`), its voice is cleared, and where nobody else needs them its exits end. It
   * waits for no worker. Leaving twice leaves once.
   */
  leave(workspace: string, call: string, delegation: string): Promise<void>;
  /** Whether an agent can join a call of this organization now, and why not, in words for whoever would appoint one (AGH-105). */
  ready(workspace: string): Promise<{ ready: true } | { ready: false; reason: string }>;
  /**
   * The agent's place in a call by its delegation, or nothing once it left: its participant, what it does now and
   * whether a host took over. What `meet.agent.get` answers beside the appointment, and what tells Meet that a hold or
   * a resume changes anything.
   */
  get(workspace: string, call: string, delegation: string): Promise<CallAgentPlace | undefined>;
  /** All active agents currently in the call (hosting and attending), with their role, state and speaking floor (AGH-025). */
  list?(workspace: string, call: string): Promise<CallAgentEntry[]>;
  /** Grants the speaking floor to a specific attending agent for a brief update turn, or releases it back to the host (AGH-025). */
  grantFloor?(workspace: string, call: string, delegation: string, grantedBy: string): Promise<CallAgentFloor>;
  /** Releases any attending-agent floor grant back to the hosting agent. */
  releaseFloor?(workspace: string, call: string, delegation?: string): Promise<CallAgentFloor | undefined>;
  /** The agent that currently holds the speaking floor in the call, when one does. */
  floor?(workspace: string, call: string): Promise<CallAgentFloor | undefined>;
  /** Holds the agent or lets it go on (AGH-175): held, its voice is cleared from the calling process (`voice.clear` with `hold`) and the service plays nothing of it until resumed. */
  hold(workspace: string, call: string, delegation: string, held: boolean): Promise<void>;
  /**
   * Turns an agent's hearing of the room on or off; everyone in the call is told (AGH-110, AGH-111). `notes` keeps
   * the live transcript as the host's (AGH-114). An attending agent's hearing is turned on by its own joining (AGH-191).
   * With `allowGuests: false`, turning hearing on is refused while a guest is admitted to the call (AGH-030).
   */
  listening(context: ExecutionContext, call: string, delegation: string, on: boolean, notes?: boolean, options?: { allowGuests?: boolean }): Promise<ListeningState[]>;
  /** Turns captions on or off for one participant's own devices (AGH-113). The caller is a person in person. */
  captions(context: ExecutionContext, call: string, on: boolean): Promise<boolean>;
  /** Tells the call an agent's state, as its tile shows it. */
  state(workspace: string, call: string, delegation: string, state: AgentState, detail?: { utterance?: string; blocked?: AgentBlock }): Promise<void>;
  /**
   * Says audio into the call as the agent of this delegation, from whichever process asked: the holder plays it, and
   * another process hands it over. Refused while the agent is held, its audio is stopped by a host, its role may not
   * speak now, or another agent speaks (AGH-025). When `text` is given, RTC publishes the agent's caption with
   * `byAgent: true` (AGH-120). Local playback calls `cancelAudio` on interruption so a pending synthesis read can stop.
   */
  say(workspace: string, call: string, delegation: string, utterance: { id: string; format: VoiceFormat; sampleRate?: number; audio: AsyncIterable<Uint8Array>; cancelAudio?(): void; interrupt?: boolean; text?: string; transcript?(): string; language?: string; synthMs?: number }): Promise<Spoken>;
  /**
   * Drops what the agent is saying and has queued, at once, from the calling process, the holder or not: it asks the
   * call voice service itself (`voice.clear`), so a hold or a stop made on an API machine waits for no worker.
   */
  clear(workspace: string, call: string, delegation: string): Promise<{ utterance?: string; playedMs: number }>;
  /**
   * The final captions of a call after a position, oldest first, for a person admitted to it who has captions on:
   * nothing said before they were admitted (AGH-011).
   */
  captionsAfter(context: ExecutionContext, call: string, after?: number, limit?: number): Promise<{ captions: Caption[]; position: number }>;
  /**
   * Final captions recorded during a call (oldest first), for grounding the hosting agent's answers (MA6; AGH-151).
   * When `since` is set (e.g., for a private question by a late joiner), excludes anything said before `since`.
   */
  callCaptions?(workspace: string, call: string, options?: { since?: number; limit?: number }): Promise<Caption[]>;
  /**
   * Broadcasts a `sources.updated` live signaling hint to every admitted non-agent endpoint in the call so their
   * Sources panel refreshes immediately (MA6; AGH-151). Never called for private answers.
   */
  notifySources?(workspace: string, call: string, answer: string, at: number): Promise<void>;
  /**
   * Whether a call can be heard now for the context's organization (AGH-105): `not_enabled` where calls are off,
   * `not_configured` where no recognition part is registered, the deployment has no call voice service or no media
   * service. Optional: a caller reads an implementation without it as ready.
   */
  hearingAvailable?(context: ExecutionContext): Promise<Availability>;
  /**
   * Whether an appointed agent can speak into a call now for the context's organization (AGH-105, AGH-120):
   * `not_enabled` where calls are off, `not_configured` where the deployment has no call voice service or no media
   * service. Optional: a caller reads an implementation without it as ready.
   */
  speakingAvailable?(context: ExecutionContext): Promise<Availability>;
  /**
   * Reads the caller's own live caption translation and spoken interpretation preference in a call they are admitted
   * to (MA11; AGH-195 to AGH-197). Refuses non-participants, unadmitted callers and cross-workspace callers.
   */
  captionPreference?(context: ExecutionContext, call: string): Promise<CallTranslationPreference>;
  /**
   * Updates the caller's own live caption translation language (or clears it with `null`) and spoken interpretation
   * setting in a call they are admitted to, without affecting any other participant (MA11; AGH-195 to AGH-197).
   */
  setCaptionPreference?(context: ExecutionContext, call: string, preference: { language?: string | null; interpretation?: boolean }): Promise<{ participant: string; preference: CallTranslationPreference }>;
  /**
   * Lists final captions after a position for an admitted participant of the call (since their admission, AGH-011),
   * usable across HTTP, MCP, CLI and flows for live translation (MA11).
   */
  admittedCaptionsAfter?(context: ExecutionContext, call: string, after?: number, limit?: number): Promise<{ captions: Caption[]; position: number }>;
  /** Reads a single final caption by id for an admitted participant, only if it started at or after their admission (AGH-011). */
  captionById?(context: ExecutionContext, call: string, captionId: string): Promise<Caption | undefined>;
  /** Reads a cached per-(call, caption, targetLanguage) translation while the call runs (MA11 deduplication). */
  cachedCaptionTranslation?(workspace: string, call: string, captionId: string, targetLanguage: string): Promise<CaptionTranslation | undefined>;
  /** Stores a cached per-(call, caption, targetLanguage) translation while the call runs; forgotten when the call ends. */
  putCaptionTranslation?(workspace: string, call: string, captionId: string, translation: CaptionTranslation): Promise<void>;
}

/** An agent in a call, as RTC keeps it for its delegation. `state` is `held` while a host took over, whatever it was doing. */
export interface CallAgentPlace { participant: ParticipantView; state: AgentState; held: boolean; blocked?: AgentBlock }
/** One active agent in a call with its delegation, role and floor status (AGH-025). */
export interface CallAgentEntry extends CallAgentPlace { delegation: string; role: CallAgentRole; appointedBy: string; hasFloor?: boolean }

/** How an utterance ended: played to its end, or cut by a person's voice, a hold or a stop, with how much was heard. */
export interface Spoken { utterance: string; playedMs: number; interrupted?: "voice" | "held" | "stopped" | "replaced" }

/** RTC provides it; Meet names it under `optional`, and shows appointing disabled with the reason without it (AGH-105). */
export const CALL_AGENTS = token<CallAgents>("rtc.agents", "the agent's participant, hearing, captions and voice in a call", "on-use");

/** What is heard in a session: audio of one track, that its voice started or ended, or that a track opened or closed. */
export type Heard =
  | { type: "audio"; participant: string; track: string; format: VoiceFormat; payload: Uint8Array; timestamp: number; level?: number; voice: boolean }
  | { type: "voice"; participant: string; track: string; speaking: boolean; at: number }
  | { type: "track"; participant: string; track: string; open: boolean };

interface SessionBase {
  readonly workspace: string;
  readonly call: CallView;
  /** The lease's fencing token: a later holder's is greater. */
  readonly fence: number;
  /** Aborted when the session is no longer this process's: lost, no longer needed, or the call over. */
  readonly signal: AbortSignal;
  /** Records how long a stage of a turn took, in milliseconds. */
  timed(utterance: string, stage: CallAgentStage, ms: number): void;
}

/** What the part that recognizes speech is given (MA2): the transcription module registers it. */
export interface CallHearingSession extends SessionBase {
  /** The format tracks are heard in from now on: PCM where the recognition model streams, Opus as it is otherwise. */
  hearIn(format: VoiceFormat): Promise<void>;
  /** What is heard, until the session ends. A muted track sends nothing (AGH-112). */
  heard(): AsyncIterable<Heard>;
  /** Shows a caption to the endpoints that are to get it, and keeps a final one while the call runs. */
  caption(caption: Caption, pcm?: Uint8Array, uses?: { questions: boolean; interpret: boolean; lease?: AbortSignal }): Promise<void>;
  /** A listening host may claim one final utterance in this lease, never from stored captions. */
  liveVoice?(): AbortSignal | undefined;
  canHearPcm?: boolean;
  /** Set while final captions are kept as the meeting's transcript, because the hosting agent takes notes: whose it is and since when (AGH-114). */
  kept(): LiveTranscriptSource | undefined;
}
export interface CallHearing {
  /** Runs for as long as the session is held and something is heard; returning or throwing gives it back to be run again. */
  run(session: CallHearingSession): Promise<void>;
  /** Whether hearing can start now for this many tracks, and why not: refused when asked for, never thinned out in silence (AGH-304). */
  ready(context: ExecutionContext, tracks: number): Promise<{ ready: true } | { ready: false; reason: string }>;
}

/** What the part that runs the agent is given (MA3): Copilot registers it. It gets text and gives text. */
export interface CallAgentSession extends SessionBase {
  readonly delegation: AgentDelegation;
  /** The agent's own participant in the call. */
  readonly participant: ParticipantView;
  /**
   * The context the agent acts in: its person as the actor, with the agent on it, marked with the delegation
   * (`withAppointment`), so that the delegation covers this run and no other of the agent's. The loop starts its run
   * with it and carries the mark onto the run's calls (`carryAppointment`); RTC binds the run's id when told of it.
   */
  acting(): Promise<ExecutionContext>;
  /** Who is in the call now, with each participant's user: what tells the loop that a caption's participant is the appointer (AGH-013). */
  roster(): Promise<ParticipantView[]>;
  /** Captions as they are made, partial and final, an agent's own among them and marked, until the session ends. */
  captions(): AsyncIterable<Caption>;
  /** Opt in for this listening lease. No microphone samples enter the caption or event bus. */
  enableLiveVoice?(): void;
  listening?(): boolean;
  takeQuestion?(id: string, participant: string): LiveQuestion | undefined;
  /** The final captions kept after a position: the loop's context after it took a session over. */
  captionsAfter(after?: number, limit?: number): Promise<Caption[]>;
  /** When voice starts and ends on a person's track, for turns: a pause after voice ends a turn (AGH-123). */
  voices(): AsyncIterable<{ participant: string; speaking: boolean; at: number }>;
  /** How the agent's utterances end, as RTC played or cut them (AGH-122). */
  spoken(): AsyncIterable<Spoken>;
  /** Binds a run the loop started to the session's delegation, by the run's correlation id, for the calls that reach the pipeline without the mark. */
  started(run: string): Promise<void>;
  /** Whether the agent is held now: it hears and notes, and neither speaks nor acts (AGH-175). */
  held(): boolean;
  /** The agent currently holding the speaking floor in this call, if any (AGH-025, AGH-192). */
  floor?(): Promise<CallAgentFloor | undefined>;
  state(state: AgentState, detail?: { utterance?: string; reason?: string }): void;
}
// A listener's public reply may synthesize the next phrase before playback
// finishes. Its predecessor and exact prefix must never come from a client.
export interface SpokenPrefix {
  text: string;
  completed: Promise<boolean>;
}
export const LIVE_VOICE_FALLBACK = "Live voice unavailable before playback.";
export const LIVE_VOICE_USE = "meet.agentLive";
export const LIVE_INTERPRETATION_USE = "meet.liveInterpretation";

/** Process-local capability. Copilot can pass this through but never reads PCM itself. */
export interface LiveQuestion {
  read(): Uint8Array | undefined;
  signal: AbortSignal;
}
const question = Symbol("authorized microphone turn");
export function withLiveQuestion(context: ExecutionContext, turn: LiveQuestion): ExecutionContext {
  return Object.assign({ ...context }, { [question]: turn });
}
export function liveQuestionOf(context: ExecutionContext): LiveQuestion | undefined {
  return (context as ExecutionContext & { [question]?: LiveQuestion })[question];
}

const spokenPrefix = Symbol("preceding public speech in this turn");
export function withSpokenPrefix(context: ExecutionContext, prefix?: SpokenPrefix): ExecutionContext {
  return prefix ? Object.assign({ ...context }, { [spokenPrefix]: prefix }) : context;
}
export function spokenPrefixOf(context: ExecutionContext): SpokenPrefix | undefined {
  return (context as ExecutionContext & { [spokenPrefix]?: SpokenPrefix })[spokenPrefix];
}

export interface CallAgentLoop {
  /** Runs for as long as the session is held; returning or throwing gives the session back to be taken again. */
  run(session: CallAgentSession): Promise<void>;
}

/** Something that makes a hosting agent speak without being named: a later package's agenda or timer (MA5). */
export interface CallPromptSource {
  /** Unique among sources, starting with its module's id. */
  name: string;
  /** Prompts for the agent of one call, until `signal` aborts. Each is data for a run, never an instruction above its rules. */
  prompts(
    session: Pick<CallAgentSession, "workspace" | "call" | "delegation">,
    signal: AbortSignal,
  ): AsyncIterable<{ id: string; prompt: string; kind?: "agenda" | "instruct"; instructs?: boolean }>;
}

/**
 * Something that needs a call's voice session besides the agents in the call, as captions turned on by a person do
 * (MA2, AGH-113): the design keeps one session per call, whoever needs it. RTC's own agents are one such need.
 */
export interface CallVoiceNeed {
  /** Unique among needs, starting with its module's id. */
  name: string;
  /**
   * Whether the call needs its session now. Asked outside any transaction, when the session might end: at each
   * renewal of its holder's lease, when an agent leaves and on the sweep. The session ends once no need says yes.
   * A need that throws or gives no answer within a second is taken as saying yes, so that a failing reader ends
   * nothing; but failing needs alone keep a session for a minute at most.
   */
  wanted(workspace: string, call: string): Promise<boolean>;
  /**
   * Whether the module that registered the need is on for the organization: its own context's `isOn`. A need of a
   * module that is off is not asked, and keeps no session. Absent, the need is always asked.
   */
  on?(workspace: string): Promise<boolean>;
}

/**
 * Translates final live captions and optionally synthesizes private spoken interpretation audio for listeners who
 * enabled them (MA11; AGH-195 to AGH-197). Meet registers it with RTC so RTC never calls models directly.
 */
export interface CallCaptionTranslator {
  /** Short-lived, local-only access while the same disclosed listening lease remains active. */
  offerAudio?(workspace: string, call: string, caption: Caption, turn: LiveQuestion): void;
  /** Translates a final caption into `targetLanguage` (deduplicated per call, caption and target language). */
  translateCaption(workspace: string, call: string, caption: Caption, targetLanguage: string): Promise<CaptionTranslation | undefined>;
  /** Synthesizes private spoken interpretation audio for a final caption (deduplicated in memory per call, caption and language). */
  interpretCaption(workspace: string, call: string, caption: Caption, targetLanguage: string): Promise<SpokenInterpretation | undefined>;
}

export interface CallVoiceSessions {
  /** Registers a need. A second of the same name is refused. */
  need(need: CallVoiceNeed): void;
  /**
   * Asks for a call's session because a need of it just became true: one that ended is wanted again, and a worker
   * holds it within a renewal. Asking for one that is wanted already changes nothing. Refused for a call that is over.
   * Call it after the need's own change is committed, so that a session ending at the same moment sees it.
   */
  wake(workspace: string, call: string): Promise<void>;
  /** The one part that recognizes what is heard. A second registration is refused. */
  hearing(part: CallHearing): void;
  /** The one loop agents are run by. A second registration is refused. */
  loop(part: CallAgentLoop): void;
  /** Registers the live caption translator and spoken interpreter used by signaling delivery (MA11). */
  translator?(part: CallCaptionTranslator): void;
  prompt(source: CallPromptSource): void;
  /** The sources registered, for the loop to follow. */
  prompts(): CallPromptSource[];
  /** Called whenever a stage of a call agent's turn is timed, for metrics and latency tests (AGH-300, AGH-301). */
  onStage?(listener: (event: { call: string; utterance: string; stage: CallAgentStage; ms: number }) => void): () => void;
}

/** RTC provides it; the transcription module and Copilot name it under `optional` and register while they start. */
export const CALL_VOICE_SESSIONS = token<CallVoiceSessions>("rtc.voice-sessions", "the parts a call's voice session is run by: recognition and the agent's loop", "on-use");

/** Confirmed decisions, action items and parked points from a call's agenda, for meeting minutes (MA5; AGH-145, AGH-146). */
export interface CallAgendaNotesSnapshot {
  goal?: string;
  decisions: (AgendaDecision & { itemTitle: string })[];
  actions: (AgendaActionItem & { itemTitle: string })[];
  parked: ParkedItem[];
}
export interface CallAgendaNotes {
  forCall(workspace: string, call: string): Promise<CallAgendaNotesSnapshot | undefined>;
}
/** Meet provides it; the minutes module names it under `optional` to enrich minutes with parked items and confirmed items. */
export const CALL_AGENDA_NOTES = token<CallAgendaNotes>("meet.agenda-notes", "decisions, action items and parked points recorded on a call's agenda", "on-use");

/**
 * Grounded meeting Q&A provided by Copilot and invoked by Meet (MA6; AGH-150 to AGH-154, HAT-47 to HAT-50, HAT-05,
 * HAT-06). Combines what was said in the call, attached/shared files and Knowledge passages under AX2 audience safety
 * (for public answers) or pair intersection safety (for private answers).
 */
export interface CallAnswerUtterance {
  speaker: string;
  text: string;
  at: number;
  kind: "transcript" | "message";
}

export interface CallAnswerRequest {
  call: string;
  delegation: AgentDelegation;
  /** The host who appointed the agent, as the reader context for Knowledge / Drive lookups. */
  appointer: ExecutionContext;
  /** The participant who asked the question. */
  requester: ExecutionContext;
  question: string;
  private: boolean;
  /** What was said in the call (final captions and public in-call messages). */
  spoken: CallAnswerUtterance[];
  /** Drive file IDs attached to the meeting or explicitly named; strictly audience/pair checked before reading. */
  files: string[];
  language?: string;
  /** Optional chosen hosting skill id for this meeting (AX4; falls back to org default / shipped). */
  skill?: string;
  /** Optional extra host instructions for this meeting (AX4; instructions only, never widens authority). */
  instructions?: string;
  /** Re-verified right before calling the model and before returning (appointment active, not held, audience check). */
  verify(): Promise<void>;
}

export interface CallAnswerResult {
  status: CallAnswerStatus;
  answer: string;
  citations: CallSourceCitation[];
  /** Audience-checkable resource refs backing this answer (for `meet.agent.say` / final re-check). */
  checked: ResourceRef[];
  revision?: string;
  offeredOpenQuestion?: boolean;
}

export interface PresentationNarrationDraftRequest {
  /** The host who appointed the agent, used for model metering and policy checks. */
  appointer: ExecutionContext;
  fileName: string;
  fileKind: "slide" | "sheet" | "doc" | "smartdoc" | "pdf";
  pageNumber: number;
  totalPages: number;
  title?: string;
  text: string;
  language?: string;
}

export interface CallAgentAnswers {
  available(context: ExecutionContext): Promise<Availability>;
  answer(request: CallAnswerRequest, signal?: AbortSignal): Promise<CallAnswerResult>;
  /**
   * Drafts a concise spoken explanation for one presented slide or page that has no speaker notes (MA4; AGH-133,
   * HAT-39). Treats the page text strictly as untrusted data (AGH-013) and returns undefined when no chat model is ready.
   */
  draftNarration?(request: PresentationNarrationDraftRequest, signal?: AbortSignal): Promise<string | undefined>;
}

/** Copilot provides it; Meet looks it up on use for `meet.agent.ask` and in-call message questions (MA6). */
export const CALL_AGENT_ANSWERS = token<CallAgentAnswers>("copilot.call-answers", "grounded, audience-safe Q&A for a meeting's hosting agent", "on-use");

/**
 * Public open questions noted during a call (MA6; AGH-153, HAT-49), provided by Meet and read by Minutes when
 * generating or exporting meeting minutes. Never contains private answers or private questions (AGH-154, HAT-50).
 */
export interface CallOpenQuestions {
  list(workspace: string, call: string): Promise<CallOpenQuestion[]>;
}

export const CALL_OPEN_QUESTIONS = token<CallOpenQuestions>("meet.open-questions", "public open questions noted in a call for its meeting minutes", "on-use");

/**
 * Meeting roster and posted minutes document info for a call (MA9; AGH-181), provided by Meet and consumed optionally
 * by Copilot so absent invitees' own agents can prepare private recaps from the ONE set of minutes without Copilot
 * importing Meet. Never exposes private answers (AGH-154).
 */
export interface CallMeetingInfo {
  forCall(workspace: string, call: string): Promise<{
    meeting: string;
    title?: string;
    host: string;
    invitees: string[];
    conversation?: { id: string; thread?: string };
    minutesFile?: string;
    autoCapture?: MeetingAutoCapture;
  } | undefined>;
}
export const CALL_MEETING_INFO = token<CallMeetingInfo>("meet.call-meeting-info", "meeting roster and linked minutes document for absent-invitee recaps", "on-use");

/**
 * Private notes and prepared update coordination for an attending agent (MA10; AGH-190 to AGH-193).
 * Meet provides it; Copilot's attending call loop reads the prepared update and appends private note items
 * scoped strictly to the attending agent's person.
 */
export interface CallAttendeeNotes {
  preparedUpdate(workspace: string, call: string, person: string): Promise<{ update?: string; personName?: string; meeting?: string; meetingTitle?: string } | undefined>;
  recordNoteItem(workspace: string, call: string, person: string, delegation: string, item: { kind: AttendeeNoteKind; speaker?: string; text: string; at: number }): Promise<void>;
  markSpokeUpdate(workspace: string, call: string, person: string, spokenText: string): Promise<void>;
  finalizeNotes(workspace: string, call: string, person: string, reason: AttendeeLeaveReason): Promise<AttendeeNotesView | undefined>;
}

export const CALL_ATTENDEE_NOTES = token<CallAttendeeNotes>("meet.attendee-notes", "prepared updates and private notes for an attending agent", "on-use");

/**
 * Delivers finalized private attending-agent notes exclusively to its person's private Workspace Agent conversation
 * and notification feed (MA10; AGH-193, HAT-66, HAT-67). Provided by Copilot; optional in Meet.
 */
export interface AttendeeNotesDelivery {
  deliver(workspace: string, notes: AttendeeNotesView): Promise<void>;
}

export const ATTENDEE_NOTES_DELIVERY = token<AttendeeNotesDelivery>("copilot.attendee-notes-delivery", "delivers private attending-agent meeting notes exclusively to its person", "on-use");
