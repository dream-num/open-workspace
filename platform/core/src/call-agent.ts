import { agentDelegationSchema, delegationListsSchema, delegationRulings, type DelegatedAct, type DelegationRole, type ListedRuling } from "./agent-delegation.ts";
import { callAgentRoles, listeningStateSchema, participantViewSchema, type CallAgentRole, type CallOrigin, type ListeningState, type ParticipantView, type Transitions } from "./call.ts";
import { callReactionSchema, type CallReaction } from "./call-interaction.ts";
import type { CapabilityAct, CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import { resourceRefSchema, type ResourceRef } from "./resource.ts";
import { activitySkillRefSchema, ROLE_INSTRUCTIONS_LIMIT, roleSkillSummarySchema } from "./skills.ts";

/*
 * The agent in a call (MA1 to MA3; requirements-agent-host, AGH-100 to AGH-125 and AGH-300 to AGH-305;
 * docs/design/agent-host.md, sections 2, 4, 7, 8 and 11): what Meet, the RTC module, the transcription module, the
 * Copilot module, the page, the native apps and programs say to each other about a Workspace Agent that joined a call
 * as a participant, hears the room and speaks. The participant kind, the endpoint's kind and the listening state are
 * in call.ts, the appointment is an agent delegation (agent-delegation.ts), and the service that carries the audio
 * has its protocol in call-voice-service.ts. Nothing here is registered by a module yet.
 *
 * - The host appoints their own agent to one call (`meet.agent.appoint`), lets it hear the room
 *   (`meet.listening.set`), holds it, and stops it (`meet.agent.stop`). Everyone in the call sees each of these.
 * - Captions and the agent's state are live messages of the call's signaling connection, to the endpoints admitted
 *   to the call and nobody else. A caption carries what a person said, so it is never an event: it is not on the
 *   outbox, reaches no flow and no outside subscriber, and is not in the audit (AGH-046).
 * - Captions are read by a person, for themselves (AGH-113): the capabilities that turn them on and list them are not
 *   tools, refuse an agent and an app, and give nothing said before the caller was admitted (AGH-011, AGH-026).
 * - What the agent says is a capability call like its other acts (`meet.agent.say`), so that the rules, its person's
 *   access, the appointment and the audit hold for speech as for a mute. It is not offered over MCP (AGH-045).
 */

/**
 * The acts each role in a call is offered, with the list a new appointment puts each on and the laxest it may be
 * moved to (agent-delegation.ts). Later packages add theirs through HOST_ACTS, by role.
 *
 * - `host`. Free is what the owner named on 2026-12-04 (AGH-170): speaking, muting, lowering hands, in-call messages.
 *   Admitting is the owner's too, but only by the host's rule (AGH-172), which MA8 builds as a guard: until then it
 *   asks. Asked first, and free where the host sets it so (AGH-171): removing a person, ending the call, starting a
 *   recording. A recording the appointment started is stopped without asking; a person's asks (the owner). Never:
 *   naming co-hosts or changing the host, and anything on its own appointment or hearing (AGH-103, AGH-013).
 *   Speaking is the role's alone (`only`): no agent says anything into a call without an appointment. The other
 *   capabilities are ones an agent also calls by its ordinary rules outside a hosting run, as its person's own agent.
 * - `attendee`. Only speaking (`meet.agent.say`, `only: true`), which RTC and Meet gate strictly on an active floor
 *   grant (AGH-025, AGH-192); an attending agent has no host act.
 */
export const CALL_ROLE_ACTS = {
  host: [
    { capability: "meet.agent.say", starts: "free", most: "free", only: true },
    { capability: "rtc.participant.restrict", starts: "free", most: "free" },
    { capability: "rtc.hand.lower", starts: "free", most: "free" },
    { capability: "meet.message.post", starts: "free", most: "free" },
    { capability: "meet.agenda.update", starts: "free", most: "free" },
    { capability: "meet.agenda.advance", starts: "free", most: "free" },
    { capability: "meet.agenda.park", starts: "free", most: "free" },
    { capability: "meet.agenda.decide", starts: "free", most: "free" },
    { capability: "meet.hand.next", starts: "free", most: "free" },
    { capability: "meet.openquestion.add", starts: "free", most: "free" },
    { capability: "meet.present.start", starts: "ask", most: "free", guarded: "A file every participant present may read is presented at once; otherwise the host is asked first (AGH-131)." },
    { capability: "meet.present.view", starts: "free", most: "free" },
    { capability: "meet.present.stop", starts: "free", most: "free" },
    { capability: "meet.present.narrate", starts: "free", most: "free" },
    { capability: "rtc.participant.admit", starts: "ask", most: "free", guarded: "The host's admission rule names the person; anyone else stays waiting and the host is told (AGH-172)." },
    { capability: "rtc.participant.remove", starts: "ask", most: "free" },
    { capability: "rtc.call.end", starts: "ask", most: "free" },
    { capability: "rtc.call.update", starts: "ask", most: "free" },
    { capability: "recording.recording.start", starts: "ask", most: "free" },
    { capability: "recording.recording.stop", starts: "ask", most: "free", guarded: "This appointment started the recording; one a person started asks (AGH-171)." },
    { capability: "meet.attendance.set", starts: "free", most: "free" },
    { capability: "meet.attendance.get", starts: "free", most: "free" },
    { capability: "meet.meeting.update", starts: "never", most: "never" },
    { capability: "meet.agent.appoint", starts: "never", most: "never" },
    { capability: "meet.agent.update", starts: "never", most: "never" },
    { capability: "meet.agent.resume", starts: "never", most: "never" },
    { capability: "meet.agent.instruct", starts: "never", most: "never" },
    { capability: "meet.listening.set", starts: "never", most: "never" },
    { capability: "meet.attendee.agent.set", starts: "never", most: "never" },
  ],
  attendee: [
    { capability: "meet.agent.say", starts: "free", most: "free", only: true },
  ],
} as const satisfies Partial<Record<DelegationRole, readonly DelegatedAct[]>>;

/** Capabilities that refuse a caller that names an agent (`namesAgent`): no agent appoints itself, widens its lists, lifts its hold, configures attending agents or turns hearing on. */
export const CALL_REFUSES_AGENTS = ["meet.agent.appoint", "meet.agent.update", "meet.agent.resume", "meet.agent.instruct", "meet.listening.set", "meet.attendee.agent.set"] as const;
/** Capabilities only a person calls for themselves, signed in to the page or an app's own session (`personInPerson`): no agent and no app reads the room through captions. */
export const CALL_PERSON_ONLY = ["meet.captions.set", "meet.captions.list"] as const;

/**
 * The numbers of the agent in a call, from the requirements' settings and defaults (section 8). Each is a setting
 * administrators change. The lease and its renewal are this design's, sized for AGH-305.
 */
export const CALL_AGENT_DEFAULTS = {
  /** The longest a hosting appointment lasts: 24 hours, Google Meet's longest meeting (AGH-003). */
  hostingMinutes: 1440,
  /** Co-hosts per meeting, the agent included, as Google Meet (AGH-103). */
  cohosts: 25,
  /** The pause that ends a person's turn, in milliseconds (AGH-123). */
  turnPauseMs: 700,
  /** How long a person's voice lasts before it stops the agent, so that short noises do not (AGH-122). */
  bargeInMs: 200,
  /** The agent's share of the speaking time outside presenting, in percent (AGH-123). */
  speakingShare: 25,
  /** The lease of a call's voice session and how often its holder renews it, in seconds. At each renewal the holder reads the delegation and the hold again. */
  leaseSeconds: 6,
  renewSeconds: 2,
  /** The longest text one `meet.agent.say` takes, in characters. */
  sayCharacters: 4000,
  /** Maximum unprompted spoken turns of a hosting agent in one call per hour (AGH-032). */
  unpromptedPerHour: 12,
  /** Minimum seconds between unprompted spoken turns of a hosting agent in a call (AGH-032). */
  unpromptedCooldownSeconds: 15,
} as const;

/** Defaults and bounds for an attending agent sent by an absent invitee (MA10; AGH-190 to AGH-193). */
export const CALL_ATTEND_DEFAULTS = {
  /** Maximum characters in a person's prepared update text read aloud by their attending agent (AGH-192). */
  maxUpdateCharacters: 1000,
  /** Maximum note entries kept per attending agent session for its person (AGH-191, AGH-193). */
  maxNoteItems: 100,
} as const;

/** What must hold, by the requirement that says so. None is a setting. */
export const CALL_AGENT_BOUNDS = {
  /** From the end of a person's question to the agent's first sound, at the 95th percentile, with streaming engines (AGH-300). */
  turnP95Ms: 2500,
  /** The workspace's own share of that: everything but the engines and the wait for the turn's end (AGH-300). */
  ownShareP95Ms: 300,
  /** From a person's speech being detected to the agent's audio stopping, at the 95th percentile (AGH-301). */
  bargeP95Ms: 300,
  /** A caption's first words, and its final text after the speaker finished (AGH-303, VOI-050). */
  captionFirstMs: 1000,
  captionFinalMs: 1000,
  /** Take over, hold, stop and revocation (AGH-302, AGH-004). */
  stopSeconds: 5,
  /**
   * The longest the media service lets the agent's endpoint go on without a renewal, whatever `rtc.mediaLeaseSeconds`
   * says: with the service's check once a second and a renewal in flight, a stop nobody delivered still lands within
   * `stopSeconds`. It has a renewal of its own, every `agentMediaRenewSeconds`, beside the call's, which follows the
   * setting.
   */
  agentMediaLeaseSeconds: 3,
  agentMediaRenewSeconds: 1,
  /** Another worker takes the agent's endpoint over as the same participant (AGH-104, AGH-305). */
  takeoverSeconds: 10,
} as const;

/*
 * Captions (AGH-112, AGH-113).
 */

/** One piece of what was said on one microphone, translated for a specific listener while keeping the original text intact (AGH-195, AGH-197). */
export interface CaptionTranslation {
  /** Target BCP 47 language tag (for example `zh-CN`, `fr`). */
  language: string;
  /** Translated caption text for the listener. */
  text: string;
  /** Source language tag detected or reported for the original utterance, when known. */
  from?: string;
}

/** Private synthesized speech of a translated caption delivered only to listeners who enabled spoken interpretation (AGH-196). */
export interface SpokenInterpretation {
  /** The final caption id this interpretation speaks. */
  captionId: string;
  /** The participant whose words are interpreted. */
  participant: string;
  /** Present when interpreting speech from a call's appointed agent (AGH-196). */
  byAgent?: true;
  /** Target BCP 47 language tag of the spoken interpretation. */
  language: string;
  /** The translated text spoken in the audio. */
  text: string;
  /** The original spoken words in their original language (AGH-197). */
  originalText: string;
  /** Base64-encoded audio bytes, delivered privately to the listener and never stored. */
  audio: string;
  /** Media type of `audio` (for example `audio/mpeg`, `audio/wav`, `audio/ogg`). */
  mediaType: string;
  /** Always true so every client marks the audio as machine interpretation (AGH-196, HAT-69). */
  machineInterpretation: true;
}

/** One piece of what was said on one microphone. A later caption of the same `id` replaces the earlier one until one is final. */
export interface Caption {
  /** Unique in the call, and the same for every text of one segment. */
  id: string;
  /** The participant whose track was heard: the speaker is the track's, never a guess from the voice (AGH-112). */
  participant: string;
  /** Set for what an agent said: marked as AI wherever it is shown, and no request to any agent (AGH-027, AGH-120). */
  byAgent?: true;
  /** The position of a final caption in the call, rising by one: what `meet.captions.list` is paged by. Absent until final. */
  position?: number;
  text: string;
  final: boolean;
  /** A language tag, where the engine says. */
  language?: string;
  /** Present when translated for this listener: `text` and `language` always keep the original spoken words (AGH-195, AGH-197). */
  translation?: CaptionTranslation;
  /** When the segment started and ended, in milliseconds since 1970 by the server's clock. */
  startAt: number;
  endAt?: number;
}

export const CAPTION_LIMITS = { textLength: 2000, page: 200 } as const;

/**
 * A call's captions after one more arrived, as a client and the loop keep them: the newer text of a segment takes
 * the place of the older, a final text is never replaced by one that is not, and the order is that of first arrival.
 */
export function applyCaption(captions: readonly Caption[], next: Caption): Caption[] {
  const at = captions.findIndex((caption) => caption.id === next.id);
  if (at < 0) return [...captions, next];
  if (captions[at].final && !next.final) return [...captions];
  return captions.map((caption, index) => index === at ? next : caption);
}

/** The captions someone admitted at `admittedAt` may be given: what was said from then on, never what came before (AGH-011). */
export const captionsSince = (captions: readonly Caption[], admittedAt: number) => captions.filter((caption) => caption.startAt >= admittedAt);

/*
 * The live transcript that is kept (AGH-114; the owner, 2026-12-04): while the hosting agent takes notes, the final
 * captions become a transcript of the meeting that the host owns, so that the minutes can cite it. It has no
 * recording. A transcript today names its recording and takes its access from it (call-artifacts.ts,
 * `Transcript.recordingRef`), so MA2 widens that contract with everyone who uses it: a transcript names either its
 * recording or this source, and one from a call has its owner and its own grants as its access (RTC-027).
 */
export const transcriptSources = ["recording", "live"] as const;
export interface LiveTranscriptSource {
  /** The call it was heard in, and what the call was held from. */
  call: string;
  origin: CallOrigin;
  /** The host who owns it, by user id. */
  owner: string;
  /** The appointment under which notes were taken. */
  delegation: string;
  /** When notes started and ended, in milliseconds since 1970: nothing said outside is in it. */
  startedAt: number;
  endedAt?: number;
}

/*
 * The agent's state, which its tile shows on its face (AGH-101). `waiting`: it asked the host and waits for the
 * answer. `held`: the host took over, and it hears and notes but neither speaks nor acts (AGH-175). `blocked`: it or
 * one of its services failed, which never affects the call (AGH-105).
 */
export const agentStates = ["idle", "listening", "thinking", "speaking", "presenting", "waiting", "held", "blocked"] as const;
export type AgentState = (typeof agentStates)[number];
const working: AgentState[] = ["idle", "listening", "thinking", "speaking", "presenting", "waiting"];
export const agentTransitions: Transitions<AgentState> = {
  idle: ["listening", "thinking", "speaking", "presenting", "held", "blocked"],
  listening: ["idle", "thinking", "held", "blocked"],
  thinking: ["idle", "listening", "speaking", "presenting", "waiting", "held", "blocked"],
  // A person's voice takes the agent from speaking back to listening (AGH-122).
  speaking: ["idle", "listening", "thinking", "presenting", "held", "blocked"],
  presenting: ["idle", "listening", "thinking", "speaking", "held", "blocked"],
  waiting: ["idle", "listening", "thinking", "speaking", "held", "blocked"],
  // Held and blocked are left only for a state it works in: resuming, or its services answering again.
  held: ["idle", "listening", "blocked"],
  blocked: ["idle", "listening", "held"],
};
/** Whether the agent may speak and act in this state: in none but `held` and `blocked`. */
export const agentWorks = (state: AgentState) => working.includes(state);
/** Why an agent is blocked, as a code a client has a message for: never free text, which could name what it was reading. */
export const agentBlocks = ["no_media", "no_voice_service", "no_recognition", "no_speech", "no_model", "no_capacity", "budget_spent", "policy", "failed"] as const;
export type AgentBlock = (typeof agentBlocks)[number];

/*
 * Host controls by the agent (MA8; requirements-agent-host, AGH-170 to AGH-176): admission rule, agent-attributed
 * host-act notices, and in-call pending confirmations.
 */

/** Whom the hosting agent admits from the waiting room without asking (AGH-172). Anyone else stays waiting and the host is asked. */
export interface CallAgentAdmitRule {
  /** Admit people invited to the meeting (host, co-hosts, invitees). Default true. */
  invited?: boolean;
  /** Admit active non-guest members of the organization. Default true. */
  organization?: boolean;
  /** User IDs or display names of named guests the agent may admit without asking. */
  namedGuests?: string[];
}

export const callAgentAdmitRuleSchema = {
  type: "object", additionalProperties: false,
  description: "Whom the hosting agent admits from the waiting room without asking (AGH-172). Nobody is ever turned away by the agent.",
  properties: {
    invited: { type: "boolean", description: "Admit people invited to the meeting. Default true." },
    organization: { type: "boolean", description: "Admit members of the organization. Default true." },
    namedGuests: { type: "array", maxItems: 100, items: { type: "string", minLength: 1, maxLength: 200 }, description: "User ids or display names of named guests the agent may admit without asking." },
  },
} as const satisfies JsonSchema;

export const hostActKinds = ["mute", "restrict", "admit", "remove", "end", "lock", "unlock", "lower_hand", "recording_start", "recording_stop", "attendance", "waiting"] as const;
export type HostActKind = (typeof hostActKinds)[number];

/** One host act performed by an appointed agent, naming both the agent and the host it acts for (AGH-176). */
export interface CallHostActNotice {
  id: string;
  call: string;
  action: HostActKind;
  capability: string;
  delegation: string;
  agent: { id: string; name: string; of: string; ofName: string };
  target?: { participant?: string; user?: string; name?: string };
  reason?: string;
  /** Private notice delivered only to the concerned person (e.g. a muted participant) and hosts (AGH-173). */
  private?: boolean;
  recipient?: string;
  at: number;
}

/** A pending AP3 confirmation request asked by the hosting agent in the call (AGH-171). */
export interface CallPendingConfirmation {
  id: string;
  capability: string;
  title: string;
  message: string;
  input?: Record<string, unknown>;
  createdAt: number;
  expiresAt?: number;
}

export const callHostActNoticeSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "call", "action", "capability", "delegation", "agent", "at"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 64 },
    call: { type: "string", minLength: 1, maxLength: 64 },
    action: { enum: [...hostActKinds] },
    capability: { type: "string", minLength: 1, maxLength: 120 },
    delegation: { type: "string", minLength: 1, maxLength: 200 },
    agent: {
      type: "object", additionalProperties: false, required: ["id", "name", "of", "ofName"],
      properties: { id: { type: "string" }, name: { type: "string" }, of: { type: "string" }, ofName: { type: "string" } },
    },
    target: {
      type: "object", additionalProperties: false,
      properties: { participant: { type: "string" }, user: { type: "string" }, name: { type: "string" } },
    },
    reason: { type: "string", maxLength: 400 },
    private: { type: "boolean" },
    recipient: { type: "string" },
    at: { type: "integer", minimum: 0 },
  },
} as const satisfies JsonSchema;

export const callPendingConfirmationSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "capability", "title", "message", "createdAt"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 200 },
    capability: { type: "string", minLength: 1, maxLength: 120 },
    title: { type: "string" },
    message: { type: "string" },
    input: { type: "object" },
    createdAt: { type: "integer", minimum: 0 },
    expiresAt: { type: "integer", minimum: 0 },
  },
} as const satisfies JsonSchema;

/*
 * Live messages: what the server tells every endpoint admitted to a call about listening, captions and the agent's
 * state, on the signaling connection, beside the `changes` of call-signaling.ts. They are hints, delivered at most
 * once and in order per connection; a client that reconnects reads the call again. They carry states and captions,
 * never something that must not be lost: a presented file is followed through the editor's own operations (AGH-130).
 */
/*
 * Grounded meeting Q&A, citations and open questions (MA6; requirements-agent-host, AGH-150 to AGH-154, AGH-010 to
 * AGH-013; HAT-47 to HAT-50, HAT-05, HAT-06):
 * - Every public answer is grounded in what was said in the call, the meeting's attached files and Knowledge passages
 *   that every non-agent participant currently present may read. Its citations appear in the call's Sources panel.
 * - When a source that would answer is unreadable by someone present, the agent withholds the answer without naming
 *   or leaking the source (`status: "withheld"`, empty citations).
 * - When no source answers, the agent says it does not know and offers to note the question as open for the minutes
 *   (`status: "unknown"`, `offeredOpenQuestion: true`).
 * - A private question (`visibility: "private"`) is answered ONLY to its requester, from what BOTH the requester and
 *   the agent's person may read, is never spoken aloud, and never appears in public Sources or minutes.
 */
export const callSourceKinds = ["transcript", "file", "message", "minutes", "passage"] as const;
export type CallSourceKind = (typeof callSourceKinds)[number];

export interface CallSourceCitation {
  id: string;
  kind: CallSourceKind;
  /** Title shown to readers who may open this source; redacted when `restricted` is true. */
  title: string;
  /** Grounding passage excerpt; redacted when `restricted` is true. */
  excerpt: string;
  /** Audience-checkable resource ref (`knowledge.passage` or `drive.file`) for AX2 re-checks. */
  resource?: ResourceRef;
  /** Underlying resource (`drive.file`, etc.) for per-reader access verification and links. */
  sourceResource?: ResourceRef;
  passageId?: string;
  revision?: string;
  speaker?: string;
  at?: number;
  /** In-app hash route (e.g. `#/file/<id>?passage=...`), opened under each reader's own access. */
  href?: string;
  /** True when the reader viewing the Sources panel no longer has access to this source (AGH-011). */
  restricted?: boolean;
}

export const callAnswerChannels = ["voice", "message", "private"] as const;
export type CallAnswerChannel = (typeof callAnswerChannels)[number];

export const callAnswerStatuses = ["answered", "withheld", "unknown"] as const;
export type CallAnswerStatus = (typeof callAnswerStatuses)[number];

export interface CallAnswerView {
  id: string;
  call: string;
  visibility: "public" | "private";
  channel: CallAnswerChannel;
  status: CallAnswerStatus;
  askedBy: { id: string; name: string };
  agent: { id: string; name: string };
  question: string;
  answer: string;
  citations: CallSourceCitation[];
  offeredOpenQuestion?: boolean;
  openQuestionId?: string;
  messageId?: string;
  utteranceId?: string;
  at: number;
}

export interface CallOpenQuestion {
  id: string;
  call: string;
  question: string;
  askedBy: { id: string; name: string };
  notedBy: { id: string; name: string };
  at: number;
}

export type CallLiveMessage =
  /** Who hears the room now: everyone is told when it changes. Empty when nobody does. */
  | { type: "listening"; listening: ListeningState[] }
  /** A private picker hint for the speaker who requested a file. No file is shared by this message. */
  | { type: "lecture.pick"; request: string; agent: string; title: string }
  /** Sent only to the endpoints of those who turned captions on. */
  | { type: "caption"; caption: Caption }
  /** Sent only to the endpoints of listeners who turned private spoken interpretation on (AGH-196). */
  | { type: "interpretation"; interpretation: SpokenInterpretation }
  | { type: "agent.state"; participant: string; state: AgentState; utterance?: string; blocked?: AgentBlock }
  /** Sent to admitted participants when a public cited answer or open question is added to the Sources panel (MA6). */
  | { type: "sources.updated"; answer: string; at: number }
  /** Ephemeral emoji reaction shown briefly to everyone in the call; stays off the business bus (AGH-046, AGH-163). */
  | { type: "reaction"; reaction: CallReaction }
  /** Whether the host allows emoji reactions in the call (AGH-163). */
  | { type: "reactions.state"; enabled: boolean }
  | { type: "host.act"; act: CallHostActNotice };

/** Server to client: live messages of one call, in order. A client ignores a `type` it does not know. */
export interface SignalingLive { version: number; event: "live"; callId: string; messages: CallLiveMessage[] }

const id = { type: "string", minLength: 1, maxLength: 64 } as const;
const time = { type: "integer", minimum: 0 } as const;

export const captionTranslationSchema = {
  type: "object", required: ["language", "text"], additionalProperties: false,
  properties: {
    language: { type: "string", minLength: 2, maxLength: 35, description: "Target BCP 47 language tag of the translated text." },
    text: { type: "string", maxLength: CAPTION_LIMITS.textLength, description: "Translated caption text for this listener." },
    from: { type: "string", minLength: 2, maxLength: 35, description: "Source language tag detected or reported for the original utterance." },
  },
} as const satisfies JsonSchema;

export const spokenInterpretationSchema = {
  type: "object",
  required: ["captionId", "participant", "language", "text", "originalText", "audio", "mediaType", "machineInterpretation"],
  additionalProperties: false,
  properties: {
    captionId: { ...id, description: "The final caption id this interpretation speaks." },
    participant: { ...id, description: "The participant whose words are interpreted." },
    byAgent: { const: true, description: "Present when interpreting speech from a call's appointed agent." },
    language: { type: "string", minLength: 2, maxLength: 35, description: "Target BCP 47 language tag of the spoken interpretation." },
    text: { type: "string", maxLength: CAPTION_LIMITS.textLength, description: "Translated text synthesized into audio." },
    originalText: { type: "string", maxLength: CAPTION_LIMITS.textLength, description: "Original spoken words in their original language." },
    audio: { type: "string", minLength: 1, description: "Base64-encoded private audio bytes." },
    mediaType: { type: "string", minLength: 3, maxLength: 100, description: "Media type of the synthesized audio." },
    machineInterpretation: { const: true, description: "Always true so listeners know the audio is machine interpretation." },
  },
} as const satisfies JsonSchema;

export const captionSchema = {
  type: "object", required: ["id", "participant", "text", "final", "startAt"], additionalProperties: false,
  properties: {
    id: { ...id, description: "Unique in the call; the same for every text of one segment." },
    participant: { ...id, description: "The participant whose track was heard." },
    byAgent: { const: true, description: "Present for what an agent said." },
    position: { type: "integer", minimum: 1, description: "The position of a final caption in the call: what meet.captions.list is paged by." },
    text: { type: "string", maxLength: CAPTION_LIMITS.textLength }, final: { type: "boolean" },
    language: { type: "string", minLength: 2, maxLength: 35, description: "A language tag, where the engine says." },
    translation: captionTranslationSchema,
    startAt: { ...time, description: "When the segment started, in milliseconds since 1970." }, endAt: time,
  },
} as const satisfies JsonSchema;

export const liveTranscriptSourceSchema = {
  type: "object", required: ["call", "origin", "owner", "delegation", "startedAt"], additionalProperties: false,
  properties: {
    call: id, origin: { type: "object", required: ["type", "id"], additionalProperties: false, properties: { type: id, id } },
    owner: { ...id, description: "The host who owns the transcript, by user id." },
    delegation: { type: "string", minLength: 1, maxLength: 200, description: "The appointment under which notes were taken." },
    startedAt: time, endedAt: time,
  },
} as const satisfies JsonSchema;

export const callSourceCitationSchema = {
  type: "object", required: ["id", "kind", "title", "excerpt"], additionalProperties: false,
  properties: {
    id, kind: { enum: [...callSourceKinds] },
    title: { type: "string", maxLength: 300 },
    excerpt: { type: "string", maxLength: 2000 },
    resource: resourceRefSchema,
    sourceResource: resourceRefSchema,
    passageId: { type: "string", minLength: 1, maxLength: 200 },
    revision: { type: "string", minLength: 1, maxLength: 200 },
    speaker: { type: "string", maxLength: 200 },
    at: time,
    href: { type: "string", maxLength: 1000 },
    restricted: { type: "boolean" },
  },
} as const satisfies JsonSchema;

const personSummarySchema = {
  type: "object", required: ["id", "name"], additionalProperties: false,
  properties: { id: { type: "string", minLength: 1, maxLength: 200 }, name: { type: "string", maxLength: 200 } },
} as const satisfies JsonSchema;

export const callAnswerViewSchema = {
  type: "object", required: ["id", "call", "visibility", "channel", "status", "askedBy", "agent", "question", "answer", "citations", "at"], additionalProperties: false,
  properties: {
    id, call: id,
    visibility: { enum: ["public", "private"] },
    channel: { enum: [...callAnswerChannels] },
    status: { enum: [...callAnswerStatuses] },
    askedBy: personSummarySchema,
    agent: personSummarySchema,
    question: { type: "string", maxLength: 4000 },
    answer: { type: "string", maxLength: 8000 },
    citations: { type: "array", items: callSourceCitationSchema },
    offeredOpenQuestion: { type: "boolean" },
    openQuestionId: id,
    messageId: id,
    utteranceId: id,
    at: time,
  },
} as const satisfies JsonSchema;

export const callOpenQuestionSchema = {
  type: "object", required: ["id", "call", "question", "askedBy", "notedBy", "at"], additionalProperties: false,
  properties: {
    id, call: id,
    question: { type: "string", minLength: 1, maxLength: 4000 },
    askedBy: personSummarySchema,
    notedBy: personSummarySchema,
    at: time,
  },
} as const satisfies JsonSchema;

export const callLiveMessageSchema = {
  oneOf: [
    { type: "object", required: ["type", "listening"], additionalProperties: false, properties: { type: { const: "listening" }, listening: { type: "array", items: listeningStateSchema } } },
    { type: "object", required: ["type", "caption"], additionalProperties: false, properties: { type: { const: "caption" }, caption: captionSchema } },
    { type: "object", required: ["type", "interpretation"], additionalProperties: false, properties: { type: { const: "interpretation" }, interpretation: spokenInterpretationSchema } },
    {
      type: "object", required: ["type", "participant", "state"], additionalProperties: false,
      properties: { type: { const: "agent.state" }, participant: id, state: { enum: [...agentStates] }, utterance: id, blocked: { enum: [...agentBlocks] } },
    },
    {
      type: "object", required: ["type", "answer", "at"], additionalProperties: false,
      properties: { type: { const: "sources.updated" }, answer: id, at: time },
    },
    { type: "object", required: ["type", "reaction"], additionalProperties: false, properties: { type: { const: "reaction" }, reaction: callReactionSchema } },
    { type: "object", required: ["type", "enabled"], additionalProperties: false, properties: { type: { const: "reactions.state" }, enabled: { type: "boolean" } } },
    {
      type: "object", required: ["type", "act"], additionalProperties: false,
      properties: { type: { const: "host.act" }, act: callHostActNoticeSchema },
    },
  ],
} as const satisfies JsonSchema;

export const signalingLiveSchema = {
  type: "object", required: ["version", "event", "callId", "messages"],
  properties: { version: { type: "integer" }, event: { const: "live" }, callId: id, messages: { type: "array", items: { type: "object", required: ["type"] } } },
} as const satisfies JsonSchema;

/*
 * The latency record (section 4 of the design): the stages of one turn, each a histogram on the metrics endpoint and
 * a field of the turn's record. `turn` and `barge` are held to AGH-300 and AGH-301; the other targets are this
 * design's budget within them, until MA3 measures them. Tests assert that stages are recorded and add up.
 */
export const callAgentStages = ["receive", "endpoint", "recognize", "think", "synthesize", "play", "turn", "barge"] as const;
export type CallAgentStage = (typeof callAgentStages)[number];
/** Milliseconds at the 50th and the 95th percentile. A turn is decided once its pause has passed and its final text is there, so `endpoint` is never under `recognize`. */
export const CALL_AGENT_TARGETS: Record<CallAgentStage, { p50: number; p95: number }> = {
  receive: { p50: 60, p95: 150 }, recognize: { p50: 300, p95: 900 }, endpoint: { p50: 720, p95: 950 }, think: { p50: 600, p95: 1000 },
  synthesize: { p50: 250, p95: 450 }, play: { p50: 20, p95: 60 },
  turn: { p50: 1700, p95: CALL_AGENT_BOUNDS.turnP95Ms }, barge: { p50: 80, p95: CALL_AGENT_BOUNDS.bargeP95Ms },
};
/** One turn as it was timed: the stages that happened, in milliseconds. */
export interface CallAgentTurn { call: string; utterance: string; at: number; stages: Partial<Record<CallAgentStage, number>>; interrupted?: boolean }
export const callAgentTurnSchema = {
  type: "object", required: ["call", "utterance", "at", "stages"], additionalProperties: false,
  properties: {
    call: id, utterance: id, at: time, interrupted: { type: "boolean" },
    stages: { type: "object", additionalProperties: false, properties: Object.fromEntries(callAgentStages.map((stage) => [stage, { type: "number", minimum: 0 }])) },
  },
} as const satisfies JsonSchema;

/**
 * The workspace's own share of a turn (AGH-300; the lead's reading, 2026-12-04): what is left of it once the engines'
 * time and the wait for the turn's end are taken away. The pause and the recognition run at the same time, both from
 * the person's last word, so the wait is the larger of the two, never their sum: taking both away would hide up to a
 * pause of the workspace's own time. `undefined` for a turn without its whole time.
 */
export function ownShareMs(turn: Pick<CallAgentTurn, "stages">, engines: { recognizeMs: number; thinkMs: number; synthesizeMs: number }, pauseMs: number = CALL_AGENT_DEFAULTS.turnPauseMs): number | undefined {
  const whole = turn.stages.turn;
  return whole === undefined ? undefined : Math.max(0, whole - Math.max(pauseMs, engines.recognizeMs) - engines.thinkMs - engines.synthesizeMs);
}

/*
 * What the host chose for the agent beside its lists, which an appointment answers with (MA1). `series`: every
 * occurrence of a recurring meeting gets an appointment of its own (AGH-003). `notes`, `voice`, `language` and `quiet`
 * are followed by the agent's hearing and voice once those exist (MA2, MA3).
 */
export interface CallAgentSettings { series?: boolean; notes?: boolean; voice?: string; language?: string; quiet?: boolean; admitRule?: CallAgentAdmitRule; attendance?: boolean; reviewBeforePost?: boolean; minutesShare?: "viewer" | "commenter" | "editor"; skill?: string; instructions?: string }
export const callAgentSettingsSchema = {
  type: "object", description: "What the host chose for the agent beside its lists.",
  properties: {
    series: { type: "boolean", description: "Every occurrence of the meeting gets an appointment of its own." }, notes: { type: "boolean" },
    voice: { type: "string" }, language: { type: "string" }, quiet: { type: "boolean", description: "It speaks only when named." },
    admitRule: callAgentAdmitRuleSchema,
    attendance: { type: "boolean", description: "True to have the agent enable attendance tracking when the call starts (AGH-174)." },
    reviewBeforePost: { type: "boolean", description: "When true ('show me first'), hold minutes for host review before posting to the meeting's conversation (AGH-180)." },
    minutesShare: { type: "string", enum: ["viewer", "commenter", "editor"], description: "Access granted to conversation members when minutes are posted: 'viewer' (default), 'commenter' or 'editor'." },
    skill: { type: "string", description: "Chosen organization hosting skill id; omitted inherits the organization default or shipped skill." },
    instructions: { type: "string", maxLength: ROLE_INSTRUCTIONS_LIMIT, description: "Extra hosting instructions added by the host for this meeting (instructions only; never widens permissions)." },
  },
} as const satisfies JsonSchema;
/**
 * Why the caller cannot appoint an agent to a call now, as a code a client has a message for (AGH-105): they do not
 * host the meeting, the call is no meeting's, the organization does not let agents host, the deployment has no media
 * service or does not keep appointments, they have no agent or paused it, another agent hosts the call, the caller is
 * itself an agent, or an app acts for the person, who must do this in person (`personInPerson`).
 */
export const appointRefusals = ["not_host", "not_meeting", "organization", "no_media", "not_installed", "no_agent", "agent_paused", "another_agent", "agent", "not_in_person"] as const;
export type AppointRefusal = (typeof appointRefusals)[number];
export interface MayAppoint { allowed: boolean; reason?: AppointRefusal; message?: string; rule?: { key: string; level: string } }
export interface CallActPolicy {
  capability: string;
  most: ListedRuling;
  rule?: { key: string; level: string };
  locked?: { level: string; reason: string };
}
const mayAppointSchema = {
  type: "object", required: ["allowed"], description: "Whether you can appoint your agent to this call now, and why not.",
  properties: {
    allowed: { type: "boolean" }, reason: { enum: [...appointRefusals] }, message: { type: "string", description: "The reason in words, in English." },
    rule: { type: "object", required: ["key", "level"], properties: { key: { type: "string" }, level: { type: "string" } } },
  },
} as const satisfies JsonSchema;
export const callActPolicySchema = {
  type: "object", required: ["capability", "most"], additionalProperties: false,
  properties: {
    capability: { type: "string" },
    most: { enum: [...delegationRulings] },
    rule: { type: "object", required: ["key", "level"], additionalProperties: false, properties: { key: { type: "string" }, level: { type: "string" } } },
    locked: { type: "object", required: ["level", "reason"], additionalProperties: false, properties: { level: { type: "string" }, reason: { type: "string" } } },
  },
} as const satisfies JsonSchema;

/*
 * Capabilities (AGH-045). Meet registers them with its implementation: MA1 appoint, get, update, hold, resume and
 * stop; MA2 listening and captions; MA3 say. The ids are the requirements' proposals, with `meet.agent.say` and
 * `meet.captions.list` added.
 */

const all = { channels: ["http", "mcp", "cli", "automation"], openWorld: false, module: "meet", version: 1, execution: "inline" } as const;
/**
 * Appointing, changing, holding, resuming and stopping a call's agent are a person's own acts, made in person
 * (AGH-002, AGH-013): Meet refuses every app, and the command line signs in as an app, so it does not offer them.
 */
const inPerson = {
  channels: ["http", "mcp", "automation"],
  leftOut: { cli: "An app never appoints, changes, holds, resumes or stops a call's agent, and the command line signs in as an app. A person does it in person, on the page or through a flow." },
} as const;
const inPersonSentence = " An app never does it: a person does it in person, on the page or through a flow.";
const call = { type: "string", minLength: 1, maxLength: 64, description: "The call's id, from meet.session.join, rtc.call.list or an rtc event." } as const;
const meeting = { type: "string", minLength: 1, maxLength: 64, description: "The meeting's id, for an appointment that waits for the meeting's next call." } as const;
// An appointment made for a meeting waits for its next call and has no delegation until that call starts: `waiting` says so.
const appointment = {
  type: "object",
  properties: { delegation: agentDelegationSchema, settings: callAgentSettingsSchema, skill: activitySkillRefSchema, waiting: { type: "boolean", description: "True while the appointment waits for the meeting's next call: it has no delegation yet." } },
} as const;
// Said without a top-level `anyOf`, which MCP clients do not take as a tool's input; the capability requires a call or a meeting.
export interface CallAgentSummary {
  delegation: string;
  role: CallAgentRole;
  appointedBy: string;
  participant: ParticipantView;
  state: AgentState;
  held: boolean;
  hasFloor?: boolean;
}

export interface CallAgentFloor {
  delegation: string;
  participant: string;
  role: CallAgentRole;
  grantedBy?: string;
}

/*
 * Attend for me (MA10; requirements-agent-host, AGH-190 to AGH-193; HAT-65 to HAT-67):
 * - An invited org member (never a guest) configures their personal agent to attend a meeting for them,
 *   optionally with a short prepared update read verbatim when called upon.
 * - While attending, the agent hears the room with a visible listening notice and records private notes
 *   delivered ONLY to its person (never visible to other participants or cross-workspace).
 */
export const attendeeNoteKinds = ["relevant", "question", "decision", "proposal"] as const;
export type AttendeeNoteKind = (typeof attendeeNoteKinds)[number];

export const attendeeLeaveReasons = ["person_joined", "call_ended", "stopped", "disallowed"] as const;
export type AttendeeLeaveReason = (typeof attendeeLeaveReasons)[number];

export interface AttendeeAgentView {
  meeting: string;
  person: string;
  personName?: string;
  agentId?: string;
  agentName?: string;
  /** Shown as "Pico · attending for Carol" on events and meetings (AGH-190, HAT-65). */
  label?: string;
  enabled: boolean;
  /** Visible ONLY to the person who wrote it (`person === caller`). */
  update?: string;
  call?: string;
  delegation?: string;
  updatedAt: number;
}

export interface AttendeeNoteItem {
  id: string;
  kind: AttendeeNoteKind;
  speaker?: string;
  text: string;
  at: number;
}

export interface AttendeeNotesView {
  id: string;
  workspace: string;
  call: string;
  meeting?: string;
  meetingTitle?: string;
  person: string;
  agentId: string;
  agentName: string;
  preparedUpdate?: string;
  spokeUpdate: boolean;
  spokenText?: string;
  leftReason?: AttendeeLeaveReason;
  items: AttendeeNoteItem[];
  summary: string;
  createdAt: number;
  updatedAt: number;
  deliveredAt?: number;
}

/** Deterministic safe pass-on response when someone asks an attending agent a question (AGH-192, HAT-66). */
export function attendeePassOnText(personName: string, language?: string): string {
  const clean = personName.trim() || "my person";
  if (language?.toLowerCase().startsWith("zh")) {
    return `\u6211\u4f1a\u628a\u8fd9\u4e2a\u95ee\u9898\u8f6c\u8fbe\u7ed9${clean}\u3002`;
  }
  return `I will pass that question on to ${clean}.`;
}

/** Normalizes whitespace for exact prepared-update verification (AGH-192). */
const normalizeSpeech = (text: string) => text.trim().replace(/\s+/g, " ");

/**
 * Verifies whether `text` is strictly permitted for an attending agent to speak aloud (AGH-192, HAT-66):
 * ONLY its person's prepared update verbatim, or the fixed pass-on response for a question.
 * Never improvises opinions, votes or commitments.
 */
export function isAttendeeSpeechAllowed(
  text: string,
  options: { preparedUpdate?: string; personName?: string; language?: string; passOn?: boolean },
): { allowed: true; kind: "update" | "pass_on" } | { allowed: false } {
  const spoken = normalizeSpeech(text);
  if (!spoken) return { allowed: false };
  const person = options.personName?.trim() || "my person";
  const passOnEn = normalizeSpeech(attendeePassOnText(person, "en"));
  const passOnZh = normalizeSpeech(attendeePassOnText(person, "zh"));
  if (spoken.toLowerCase() === passOnEn.toLowerCase() || spoken === passOnZh) {
    return { allowed: true, kind: "pass_on" };
  }
  if (!options.passOn && options.preparedUpdate) {
    const prepared = normalizeSpeech(options.preparedUpdate);
    if (prepared && spoken === prepared) {
      return { allowed: true, kind: "update" };
    }
  }
  return { allowed: false };
}

export const attendeeAgentViewSchema = {
  type: "object", required: ["meeting", "person", "enabled", "updatedAt"], additionalProperties: false,
  properties: {
    meeting: id,
    person: { type: "string", minLength: 1, maxLength: 200 },
    personName: { type: "string", maxLength: 200 },
    agentId: { type: "string", minLength: 1, maxLength: 200 },
    agentName: { type: "string", maxLength: 200 },
    label: { type: "string", maxLength: 300 },
    enabled: { type: "boolean" },
    update: { type: "string", maxLength: CALL_ATTEND_DEFAULTS.maxUpdateCharacters },
    call: id,
    delegation: { type: "string", minLength: 1, maxLength: 200 },
    updatedAt: time,
  },
} as const satisfies JsonSchema;

export const attendeeNoteItemSchema = {
  type: "object", required: ["id", "kind", "text", "at"], additionalProperties: false,
  properties: {
    id,
    kind: { enum: [...attendeeNoteKinds] },
    speaker: { type: "string", maxLength: 200 },
    text: { type: "string", minLength: 1, maxLength: 2000 },
    at: time,
  },
} as const satisfies JsonSchema;

export const attendeeNotesViewSchema = {
  type: "object", required: ["id", "workspace", "call", "person", "agentId", "agentName", "spokeUpdate", "items", "summary", "createdAt", "updatedAt"], additionalProperties: false,
  properties: {
    id,
    workspace: { type: "string", minLength: 1, maxLength: 200 },
    call: id,
    meeting: id,
    meetingTitle: { type: "string", maxLength: 300 },
    person: { type: "string", minLength: 1, maxLength: 200 },
    agentId: { type: "string", minLength: 1, maxLength: 200 },
    agentName: { type: "string", maxLength: 200 },
    preparedUpdate: { type: "string", maxLength: CALL_ATTEND_DEFAULTS.maxUpdateCharacters },
    spokeUpdate: { type: "boolean" },
    spokenText: { type: "string", maxLength: CALL_ATTEND_DEFAULTS.maxUpdateCharacters },
    leftReason: { enum: [...attendeeLeaveReasons] },
    items: { type: "array", items: attendeeNoteItemSchema },
    summary: { type: "string", maxLength: 8000 },
    createdAt: time,
    updatedAt: time,
    deliveredAt: time,
  },
} as const satisfies JsonSchema;

export const callAgentSummarySchema = {
  type: "object", required: ["delegation", "role", "appointedBy", "participant", "state", "held"], additionalProperties: false,
  properties: {
    delegation: { type: "string", minLength: 1, maxLength: 200 },
    role: { enum: [...callAgentRoles] },
    appointedBy: { type: "string", minLength: 1, maxLength: 200 },
    participant: participantViewSchema,
    state: { enum: [...agentStates] },
    held: { type: "boolean" },
    hasFloor: { type: "boolean" },
  },
} as const satisfies JsonSchema;

export const callAgentFloorSchema = {
  type: "object", required: ["delegation", "participant", "role"], additionalProperties: false,
  properties: {
    delegation: { type: "string", minLength: 1, maxLength: 200 },
    participant: { type: "string", minLength: 1, maxLength: 64 },
    role: { enum: [...callAgentRoles] },
    grantedBy: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const satisfies JsonSchema;

const either = { type: "object", additionalProperties: false, properties: { call, meeting } } as const;
const stopInput = {
  type: "object", additionalProperties: false,
  properties: {
    call, meeting,
    delegation: { type: "string", minLength: 1, maxLength: 200, description: "Optional appointment delegation id to stop, such as a specific attending agent." },
    role: { enum: [...callAgentRoles], description: "Set to 'attending' to stop your own attending agent in the call." },
  },
} as const;
const hosts: CapabilityAct[] = [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }];
const only = { type: "object", required: ["call"], additionalProperties: false, properties: { call } } as const;
const notes = { type: "boolean", description: "True to have the agent take notes: the live transcript is then kept as your transcript of the meeting, and the listening notice says so." } as const;
const noTool = "Captions are read by a person in the call, for themselves: a tool would let an outside agent read the whole room with nobody told (AGH-026, AGH-113).";
const noDevice = "A flow is not in a call: it has no device that shows a participant captions.";
const noTerminal = "The command line signs in as an app, and captions are for a person reading in the call: an app is refused, so a command would only ever be refused.";

export const callAgentCapabilities = {
  appoint: {
    ...all, ...inPerson, id: "meet.agent.appoint", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"], when: "call" }, { act: "host", resource: "meet.meeting", target: "meeting", reaches: ["people"], when: "meeting" }, { act: "enable", resource: "copilot.agent" }],
    description: "Appoints your own Workspace Agent to host a meeting you host: name a running call, or a meeting, whose next call then gets the appointment in your name when it starts, whoever starts it. The agent joins as a co-host marked as an agent and stays when you close the page. It calls the capabilities on its free list without asking, asks you about those on its ask list and never calls those on its never list. Refused for a caller that names an agent, and while another person's agent hosts the call. Answers the appointment; appointing again answers the one in force." + inPersonSentence,
    input: {
      type: "object", additionalProperties: false,
      properties: {
        call, meeting: { ...meeting, description: "The meeting's id, to appoint before its call starts." },
        role: { enum: [...callAgentRoles], description: "Whether to appoint as the call's single hosting agent ('host', default) or as an attending agent for an invitee ('attending')." },
        update: { type: "string", maxLength: CALL_ATTEND_DEFAULTS.maxUpdateCharacters, description: "Optional short prepared update for an attending agent to read aloud verbatim when given the floor (AGH-192)." },
        series: { type: "boolean", description: "For a recurring meeting: appoint for every occurrence, each getting an appointment of its own when its call starts." },
        hear: { type: "boolean", description: "True to let the agent hear the room from the start, as meet.listening.set does." }, notes,
        admitRule: callAgentAdmitRuleSchema,
        attendance: { type: "boolean", description: "True to turn attendance tracking on for this call when the agent joins (AGH-174)." },
        reviewBeforePost: { type: "boolean", description: "When true ('show me first'), hold minutes for host review before posting to the meeting's conversation." },
        minutesShare: { type: "string", enum: ["viewer", "commenter", "editor"], description: "Access granted to conversation members when minutes are posted: 'viewer' (default), 'commenter' or 'editor'." },
        lists: { ...delegationListsSchema, description: "The acts it does without asking, asks about and never does; each act's starting list when left out. An act is taken on no laxer list than the organization lets it be moved to." },
        skill: { type: "string", maxLength: 100, description: "Optional hosting skill id published by this organization; leave out or pass empty string to use the organization default or shipped Host a meeting skill." },
        instructions: { type: "string", maxLength: ROLE_INSTRUCTIONS_LIMIT, description: "Optional extra hosting instructions for this meeting (instructions only; never widens what the agent may do)." },
      },
    },
    output: appointment,
  },
  get: {
    ...all, id: "meet.agent.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "rtc.call", target: "call" }],
    description: "Answers the agent appointed to host a call you take part in or are invited to: the appointment with its lists and its end, the agent's participant, its state and who hears the room. Answers nothing under delegation when no agent is appointed. Name a meeting instead of a call to read an appointment that waits for the meeting's next call. Says whether you can appoint your own agent now, and why not.",
    input: either,
    output: {
      type: "object",
      properties: {
        delegation: agentDelegationSchema, participant: participantViewSchema, state: { enum: [...agentStates] }, listening: { type: "array", items: listeningStateSchema },
        agents: { type: "array", items: callAgentSummarySchema, description: "All agents currently in the call (hosting and attending), with their role, state and speaking floor." },
        floor: callAgentFloorSchema,
        settings: callAgentSettingsSchema, skill: activitySkillRefSchema, availableSkills: { type: "array", items: roleSkillSummarySchema },
        waiting: appointment.properties.waiting, appoint: mayAppointSchema,
        pending: { type: "array", items: callPendingConfirmationSchema, description: "Pending host-act confirmations waiting for the appointer in this call (AGH-171)." },
        activity: { type: "array", items: callHostActNoticeSchema, description: "Host acts performed by the appointed agent in this call, with private notices scoped to their recipient and hosts (AGH-173, AGH-176)." },
        actPolicies: { type: "array", items: callActPolicySchema, description: "Effective organization/group policy ceilings and locks for each hosting act (AGH-030, HAT-16)." },
      },
    },
  },
  update: {
    ...all, ...inPerson, id: "meet.agent.update", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, acts: hosts,
    description: "Changes the appointed agent's lists, notes, voice, language, hosting skill, extra meeting instructions or whether it speaks only when named, as the one who appointed it. An act is taken on no laxer list than the organization lets it be moved to. Refused for a caller that names an agent. Name the revision read; a changed appointment is a conflict. Answers the appointment." + inPersonSentence,
    input: {
      type: "object", required: ["call", "revision"], additionalProperties: false,
      properties: {
        call, revision: { type: "integer", minimum: 1, description: "The appointment's revision as read with meet.agent.get." }, lists: delegationListsSchema, notes,
        voice: { type: "string", minLength: 1, maxLength: 100, description: "A voice of the organization's speech model, by its name." },
        language: { type: "string", minLength: 2, maxLength: 35, description: "The language it speaks, as a tag; the meeting's when left out." },
        quiet: { type: "boolean", description: "True to have it speak only when named." },
        admitRule: callAgentAdmitRuleSchema,
        attendance: { type: "boolean", description: "True to have the agent enable attendance tracking for the call (AGH-174)." },
        reviewBeforePost: { type: "boolean", description: "When true ('show me first'), hold minutes for host review before posting to the meeting's conversation." },
        minutesShare: { type: "string", enum: ["viewer", "commenter", "editor"], description: "Access granted to conversation members when minutes are posted: 'viewer' (default), 'commenter' or 'editor'." },
        skill: { type: "string", maxLength: 100, description: "Chosen organization hosting skill id, or empty string to inherit the organization default." },
        instructions: { type: "string", maxLength: ROLE_INSTRUCTIONS_LIMIT, description: "Extra hosting instructions for this meeting, or empty string to clear (instructions only; never widens permissions)." },
      },
    },
    output: appointment,
  },
  hold: {
    ...all, ...inPerson, id: "meet.agent.hold", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, acts: hosts,
    description: "Takes over from the agent appointed to a call, as a host or co-host: within five seconds it stops speaking and acting, what it had queued is dropped, and it goes on hearing and noting. It stays appointed until meet.agent.resume or meet.agent.stop. Answers the agent's state." + inPersonSentence,
    input: only, output: { type: "object", required: ["state"], properties: { state: { enum: [...agentStates] } } },
  },
  resume: {
    ...all, ...inPerson, id: "meet.agent.resume", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, acts: hosts,
    description: "Lets the agent appointed to a call host again after it was held, as the one who appointed it. Refused for a caller that names an agent. Answers the agent's state." + inPersonSentence,
    input: only, output: { type: "object", required: ["state"], properties: { state: { enum: [...agentStates] } } },
  },
  stop: {
    ...all, ...inPerson, id: "meet.agent.stop", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, acts: hosts,
    description: "Stops the agent appointed to a call, as the one who appointed it, a host of the call or an administrator: its appointment ends, its next act is refused, and within five seconds it stops speaking and presenting and leaves the call. Name a meeting instead of a call to take back an appointment that waits for the meeting's next call. Set role to 'attending' or name a delegation id to stop an attending agent. Answers the ended appointment." + inPersonSentence,
    input: stopInput, output: appointment,
  },
  floor: {
    ...all, id: "meet.agent.floor", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, acts: hosts,
    description: "Coordinates the speaking floor among agents in a call (AGH-025): only one agent speaks at a time, the hosting agent has priority, and an attending agent may speak only during a brief turn explicitly granted by a host, co-host or the hosting agent. Pass delegation to grant a turn to an attending agent, or release: true to return the floor to the hosting agent.",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: {
        call,
        delegation: { type: "string", minLength: 1, maxLength: 200, description: "The attending agent's delegation id to grant a speaking turn to." },
        release: { type: "boolean", description: "True to release the floor from an attending agent back to the hosting agent." },
      },
    },
    output: { type: "object", properties: { floor: callAgentFloorSchema } },
  },
  listen: {
    ...all, ...inPerson, openWorld: true, id: "meet.listening.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [...hosts, { act: "transcribe", resource: "rtc.call", target: "call", reaches: ["people", "outside"] }, { act: "spend", resource: "models.use" }],
    description: "Turns the appointed agent's hearing of the whole room on or off, as the host of the call. While it is on, every unmuted track in the call is sent to the organization's speech recognition model as a stream, and everyone in the call is shown that the agent is listening. Refused for a caller that names an agent, and where the organization forbids it. Answers who hears the room now." + inPersonSentence,
    input: { type: "object", required: ["call", "on"], additionalProperties: false, properties: { call, on: { type: "boolean", description: "True to turn hearing on, false to turn it off." } } },
    output: { type: "object", required: ["listening"], properties: { listening: { type: "array", items: listeningStateSchema } } },
  },
  captions: {
    ...all, openWorld: true, channels: ["http"], id: "meet.captions.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "transcribe", resource: "rtc.call", target: "call", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
    leftOut: { mcp: noTool, cli: noTerminal, automation: noDevice },
    description: "Turns live captions on or off for yourself in a call you are admitted to, where the organization turned captions on: the call's unmuted tracks are then sent to its speech recognition model, and your devices are sent who said what as it is said. Nobody else is told. Only a person calls it for themselves: an agent and an app are refused. Answers whether captions are on for you.",
    input: { type: "object", required: ["call", "on"], additionalProperties: false, properties: { call, on: { type: "boolean", description: "True to receive captions, false to stop." } } },
    output: { type: "object", required: ["on"], properties: { on: { type: "boolean" } } },
  },
  captionList: {
    ...all, channels: ["http"], id: "meet.captions.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "transcribe", resource: "rtc.call", target: "call" }], leftOut: { mcp: noTool, cli: noTerminal, automation: noDevice },
    description: "Lists the final captions of a call you are admitted to and have captions on in, oldest first, after a position: who spoke, by participant, the text and when. Nothing said before you were admitted is given. Only a person calls it for themselves: an agent and an app are refused. Answers the captions and the position to ask after next.",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: {
        call, after: { type: "integer", minimum: 0, description: "The position of the last caption already read; left out, the list starts where you were admitted." },
        limit: { type: "integer", minimum: 1, maximum: CAPTION_LIMITS.page, description: "How many, 50 when left out." },
      },
    },
    output: { type: "object", required: ["captions", "position"], properties: { captions: { type: "array", items: captionSchema }, position: { type: "integer", minimum: 0 } } },
  },
  say: {
    ...all, openWorld: true, channels: ["http", "cli"], id: "meet.agent.say", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "speak", resource: "rtc.call", target: "call", reaches: ["people", "outside"] }, { act: "spend", resource: "models.use" }],
    leftOut: {
      mcp: "No tool makes audio in a call: the capability that carries the agent's own voice is kept from outside agents, as starting a voice session is (VOI-042).",
      automation: "Not a step of flows: a flow has no place in a running call, and an appointed agent speaks by its own run.",
    },
    description: "Says a text aloud in a call as the agent appointed to it: the text is sent to the organization's speech model, and everyone in the call hears it, captioned and marked as AI. Name the sources the text was made from: it is said only if everyone present may read each of them now. Only the appointed agent's own run, or its person, may. Answers the utterance's id once it is queued; the agent's state says when it speaks and when it was interrupted.",
    input: {
      type: "object", required: ["call", "text"], additionalProperties: false,
      properties: {
        call, text: { type: "string", minLength: 1, maxLength: CALL_AGENT_DEFAULTS.sayCharacters, description: "What to say, as plain text everyone in the call may hear." },
        delegation: { type: "string", minLength: 1, maxLength: 200, description: "Optional delegation id when an attending agent speaks during its granted floor turn." },
        passOn: { type: "boolean", description: "True when an attending agent states that it will pass a question on to its person (AGH-192)." },
        sources: { type: "array", maxItems: 40, items: resourceRefSchema, description: "What the text was made from, beside what was said in the call. Each is checked again against everyone present before anything is said (AGH-011)." },
        audience: { type: "string", minLength: 1, maxLength: 200, description: "The audience's revision the sources were checked for; when it has changed the check is made anew." },
        language: { type: "string", minLength: 2, maxLength: 35, description: "The text's language as a tag; the appointment's when left out." },
        interrupt: { type: "boolean", description: "True to end what the agent is saying now and say this instead; otherwise it is said after." },
        answer: {
          type: "object", required: ["question"], additionalProperties: false,
          description: "Optional grounded answer metadata recorded to the call's public Sources panel after audience verification (MA6).",
          properties: {
            question: { type: "string", minLength: 1, maxLength: 4000 },
            askedBy: personSummarySchema,
            status: { enum: [...callAnswerStatuses] },
            citations: { type: "array", maxItems: 40, items: callSourceCitationSchema },
            offeredOpenQuestion: { type: "boolean" },
          },
        },
      },
    },
    output: {
      type: "object", required: ["utterance"],
      properties: {
        utterance: { ...id, description: "The utterance's id, as the agent's state names it." },
        answerId: id,
        playedMs: { type: "integer", minimum: 0, description: "Milliseconds of synthesized audio played into the call." },
        announced: { type: "boolean", description: "True when the agent prepended its first-speech AI assistant self-announcement in this call (BP65 W.1)." },
        spokenText: { type: "string", description: "The actual text synthesized and spoken into the call, including any first-speech AI disclosure announcement." },
        interrupted: { enum: ["voice", "held", "stopped", "replaced"], description: "Present when speech was cut short by barge-in, hold, stop or replacement." },
      },
    },
  },
  ask: {
    ...all, openWorld: true, id: "meet.agent.ask", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "post", resource: "meet.session", target: "call", reaches: ["people", "outside"] }, { act: "spend", resource: "models.use" }],
    description: "Asks the hosting agent of an active call a grounded question (AGH-150 to AGH-154). Public questions use only what was said in the call, attached files and Knowledge passages every current participant may read, publishing citations to the Sources panel and optionally posting to in-call chat or speaking aloud. Private questions (private: true) answer ONLY the requester from what both the requester and the agent's person may read, and are never spoken or included in public Sources or minutes.",
    input: {
      type: "object", required: ["call", "question"], additionalProperties: false,
      properties: {
        call,
        question: { type: "string", minLength: 1, maxLength: 4000, description: "The question to ask the call's hosting agent." },
        private: { type: "boolean", description: "True to ask in private: visible only to you, never spoken aloud, and excluded from public Sources and minutes." },
        replyIn: { enum: ["message", "voice", "sources"], description: "Where to deliver a public answer: 'message' posts in the in-call chat and Sources (default for public), 'voice' speaks aloud and updates Sources, 'sources' updates Sources only. Private questions never speak or post publicly." },
        files: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 100 }, description: "Optional Drive file ids to consider alongside meeting files and Knowledge; still checked against the audience." },
        noteIfUnknown: { type: "boolean", description: "For a public question with no grounded source, also note it as an open question for the minutes." },
      },
    },
    output: { type: "object", required: ["answer"], properties: { answer: callAnswerViewSchema } },
  },
  sources: {
    ...all, id: "meet.sources.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "meet.session", target: "call" }],
    description: "Lists the public cited answers and open questions in a call's Sources panel (AGH-151), plus your own private answers when includePrivate is true (never anyone else's). Each citation is checked against your own current access.",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: {
        call,
        includePrivate: { type: "boolean", description: "True to also include your own private answers in this call; never returns other participants' private answers." },
      },
    },
    output: {
      type: "object", required: ["answers", "openQuestions"],
      properties: {
        answers: { type: "array", items: callAnswerViewSchema },
        privateAnswers: { type: "array", items: callAnswerViewSchema },
        openQuestions: { type: "array", items: callOpenQuestionSchema },
      },
    },
  },
  noteOpenQuestion: {
    ...all, id: "meet.openquestion.add", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "post", resource: "meet.session", target: "call", reaches: ["people"] }],
    description: "Notes an unanswered public question from a call as an open question for the meeting's minutes (AGH-153, HAT-49). Visible to everyone in the call and included in generated minutes; private questions are never noted here.",
    input: {
      type: "object", required: ["call", "question"], additionalProperties: false,
      properties: {
        call,
        question: { type: "string", minLength: 1, maxLength: 4000, description: "The unanswered question to record as open for the minutes." },
        answerId: { ...id, description: "Optional public answer id that offered to note this open question." },
      },
    },
    output: { type: "object", required: ["openQuestion"], properties: { openQuestion: callOpenQuestionSchema } },
  },
  attendeeSet: {
    ...all, ...inPerson, id: "meet.attendee.agent.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [
      { act: "read", resource: "meet.meeting", target: "meeting", when: "meeting" },
      { act: "read", resource: "rtc.call", target: "call", when: "call" },
      { act: "enable", resource: "copilot.agent" },
    ],
    description: "Configures or cancels sending your own Workspace Agent to attend a meeting or running call on your behalf when you cannot come, with an optional short prepared update read verbatim when called upon (AGH-190 to AGH-192). Invited organization members only; guests, agents and apps acting for a person are refused, and a host or organization may disallow attending agents." + inPersonSentence,
    input: {
      type: "object", required: ["enabled"], additionalProperties: false,
      properties: {
        meeting: { ...meeting, description: "The meeting's id, to configure attending before or during its call." },
        call,
        enabled: { type: "boolean", description: "True to send your personal agent to attend for you; false to cancel or withdraw it." },
        update: { type: "string", maxLength: CALL_ATTEND_DEFAULTS.maxUpdateCharacters, description: "Optional short prepared update for your attending agent to read aloud verbatim when given the floor (AGH-192)." },
      },
    },
    output: {
      type: "object", required: ["attending"],
      properties: {
        attending: attendeeAgentViewSchema,
        delegation: agentDelegationSchema,
      },
    },
  },
  attendeeNotesGet: {
    ...all, id: "meet.attendee.notes.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "meet.session" }],
    description: "Reads the private meeting notes prepared exclusively for you by your attending agent for a call or meeting (AGH-191, AGH-193). Never returns another person's private notes.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        call,
        meeting: { ...meeting, description: "The meeting's id, to read the latest private attending notes for that meeting." },
      },
    },
    output: {
      type: "object",
      properties: { notes: attendeeNotesViewSchema },
    },
  },
  attendeeNotesList: {
    ...all, id: "meet.attendee.notes.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "meet.session" }],
    description: "Lists your own private meeting notes collected by your attending agent across recent meetings (AGH-191, AGH-193). Strictly scoped to the signed-in person.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Maximum number of note records to return (default 20)." },
      },
    },
    output: {
      type: "object", required: ["notes"],
      properties: { notes: { type: "array", items: attendeeNotesViewSchema } },
    },
  },
  attendeeAvailability: {
    ...all, id: "meet.attendee.agent.availability", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "meet.session" }],
    description: "Checks whether the signed-in member may send their personal Workspace Agent to attend a meeting or answer an incoming call on their behalf: requires both organization admin enablement and a configured AI model (ADR 0117).",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        meeting: { ...meeting, description: "Optional meeting id to also verify host allowance on that specific meeting." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["available", "adminEnabled", "modelConfigured"],
      properties: {
        available: { type: "boolean" },
        adminEnabled: { type: "boolean" },
        modelConfigured: { type: "boolean" },
        agentName: { type: "string" },
        reason: { type: "string" },
      },
    },
  },
  callAnswerAgent: {
    ...all, ...inPerson, id: "meet.call.answer.agent", kind: "command", effect: "write", idempotent: false, audited: true, requires: { scopes: ["write"] },
    acts: [
      { act: "read", resource: "rtc.call", target: "call" },
      { act: "enable", resource: "copilot.agent" },
    ],
    description: "Answers a ringing incoming call or meeting invitation by sending your own Workspace Agent to attend on your behalf without interrupting any call you are already in (ADR 0097, ADR 0117). Requires both organization admin enablement and a configured AI model." + inPersonSentence,
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: {
        call,
        update: { type: "string", maxLength: CALL_ATTEND_DEFAULTS.maxUpdateCharacters, description: "Optional short prepared update for your attending agent to share in the call." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["call", "delegation", "agentName", "dismissedRing"],
      properties: {
        call,
        delegation: agentDelegationSchema,
        agentName: { type: "string" },
        dismissedRing: { type: "boolean" },
      },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

const ref = { type: "string", description: "The call's id; read it with rtc.call.get." } as const;
const user = { type: "string", description: "The person's user id." } as const;
const event = (type: string, description: string, properties: Record<string, unknown>): EventDefinition =>
  ({ type, version: 1, description, resource: "rtc.call", data: { type: "object", required: ["call"], properties: { call: ref, ...properties } } });
const delegation = { type: "string", description: "The appointment's id; read it with meet.agent.get." } as const;
const account = { type: "string", description: "The agent's account id." } as const;

/** Events refer to what changed and never carry speech: no caption and no text of what the agent said (AGH-046). */
export const callAgentEvents: EventDefinition[] = [
  event("meet.agent.appointed", "A host appointed their Workspace Agent to host a call, and it joined as a co-host marked as an agent.", {
    delegation, account, by: user, expiresAt: { type: "integer", description: "When the appointment ends at the latest, in milliseconds since 1970." },
  }),
  event("meet.agent.updated", "The lists, the notes, the voice or the language of the agent appointed to a call were changed by the one who appointed it.", {
    delegation, account, revision: { type: "integer", description: "The appointment's revision now." },
  }),
  event("meet.agent.held", "A host took over from the agent appointed to a call, or let it host again.", {
    delegation, account, by: user, held: { type: "boolean", description: "True when it was held, false when it was resumed." },
  }),
  event("meet.agent.stopped", "The agent appointed to a call was stopped or its appointment ended: it acts and speaks no more and leaves the call.", {
    delegation, account, by: user,
    reason: { type: "string", enum: ["stopped", "expired", "place_ended", "appointer_left", "agent_paused", "removed", "replaced"], description: "Why the appointment ended." },
  }),
  event("meet.agent.floor.changed", "The speaking floor among agents in a call was granted to an attending agent or returned to the hosting agent.", {
    delegation, participant: { type: "string", description: "The participant id of the agent holding the floor, when one does." },
    role: { type: "string", enum: [...callAgentRoles], description: "Whether the floor is held by the hosting agent or an attending agent." },
    by: user,
  }),
  event("meet.listening.changed", "An agent's hearing of the whole room was turned on or off; everyone in the call is shown it.", {
    on: { type: "boolean" }, participant: { type: "string", description: "The listening agent's participant id in the call." }, by: user,
    notes: { type: "boolean", description: "Whether notes are taken, so that the live transcript is kept as the host's." },
  }),
  event("meet.answer.posted", "The hosting agent published a grounded public answer with its citations to the call's Sources panel; private answers emit no event.", {
    answer: { type: "string", description: "The public answer's id; read it with meet.sources.list." },
    status: { type: "string", enum: [...callAnswerStatuses], description: "Whether the question was answered, withheld for audience safety, or had no source." },
  }),
  event("meet.openquestion.noted", "An unanswered public question was noted as open for the call's minutes.", {
    question: { type: "string", description: "The open question's id; read it with meet.sources.list." },
  }),
  event("meet.agent.acted", "An appointed agent performed a host control act in a call, naming the agent and the host it acted for (AGH-176).", {
    id: { type: "string", description: "The host-act record id." },
    delegation,
    action: { type: "string", enum: [...hostActKinds] },
    capability: { type: "string" },
    agent: { type: "string", description: "The agent's account id." },
    agentName: { type: "string", description: "The agent's display label, e.g. Mochi · Ada's agent." },
    onBehalfOf: user,
    target: { type: "string", description: "The target participant id, when applicable." },
    targetUser: { type: "string", description: "The target user id, when applicable." },
    reason: { type: "string" },
    private: { type: "boolean" },
  }),
  {
    type: "meet.attendee.agent.changed", version: 1, resource: "meet.meeting",
    description: "An invited organization member enabled or cancelled sending their personal agent to attend a meeting.",
    data: {
      type: "object", required: ["meeting", "person", "enabled"],
      properties: {
        meeting: { type: "string", description: "The meeting's id." },
        call: ref,
        person: user,
        enabled: { type: "boolean" },
      },
    },
  },
  {
    type: "meet.attendee.notes.ready", version: 1, resource: "meet.meeting", audience: "actor", flowSubjectRead: true,
    description: "Private attending notes were finalized for an invitee whose agent attended a call; delivered and readable only by that invitee.",
    data: {
      type: "object", required: ["call", "person", "noteId"],
      properties: {
        call: ref,
        meeting: { type: "string", description: "The meeting's id, when known." },
        person: user,
        noteId: { type: "string", description: "The private note record id; read with meet.attendee.notes.get." },
      },
    },
  },
];
