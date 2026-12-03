import { agentDelegationSchema, delegationListsSchema, type DelegationLists } from "./agent-delegation.ts";
import { listeningStateSchema, participantViewSchema, type ListeningState, type Transitions } from "./call.ts";
import type { CapabilityAct, CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * The agent in a call (MA1 to MA3; requirements-agent-host, AGH-100 to AGH-125 and AGH-300 to AGH-305;
 * docs/design/agent-host.md, sections 2, 4, 7, 8 and 11): what Meet, the RTC module, the transcription module, the
 * Copilot module, the page, the native apps and programs say to each other about a Workspace Agent that joined a call
 * as a participant, hears the room and speaks. The participant kind and the listening state are in call.ts, the
 * appointment is an agent delegation (agent-delegation.ts), and the service that carries the audio has its protocol
 * in call-voice-service.ts. Nothing here is registered by a module yet.
 *
 * - The host appoints their own agent to one call (`meet.agent.appoint`), lets it hear the room
 *   (`meet.listening.set`), holds it, and stops it (`meet.agent.stop`). Everyone in the call sees each of these.
 * - Captions and the agent's state are live messages of the call's signaling connection, to the endpoints admitted
 *   to the call and nobody else. A caption carries what a person said, so it is never an event: it is not on the
 *   outbox, reaches no flow and no outside subscriber, and is not in the audit (AGH-046).
 * - What the agent says is a capability call like its other acts (`meet.agent.say`), so that the rules, its person's
 *   access, the appointment and the audit hold for speech as for a mute. It is not offered over MCP (AGH-045).
 */

/** The client kind of the agent's endpoint, which the server holds (AGH-100, AGH-104). MA1 adds it to an endpoint's kinds. */
export const AGENT_CLIENT_KIND = "agent";

/**
 * The lists a hosting appointment starts with. Free is what the owner named on 2026-12-04 (AGH-170): speaking, muting,
 * admitting, lowering hands and in-call messages. Asked about first is the lead's reading (AGH-171): removing a
 * person, ending the call for everyone and recording. The host moves each to a stricter list within the
 * organization's policy (AGH-030); later packages add their acts through HOST_ACTS.
 */
export const HOSTING_LISTS: DelegationLists = {
  free: ["meet.agent.say", "rtc.participant.restrict", "rtc.participant.admit", "rtc.hand.lower", "meet.message.post"],
  ask: ["rtc.participant.remove", "rtc.call.end", "recording.recording.start", "recording.recording.stop"],
  never: [],
};

/**
 * The numbers of the agent in a call, from the requirements' settings and defaults (section 8). Each is a setting
 * administrators change, but the stop's bound. The lease and its renewal are this design's, sized for AGH-305.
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
  /** The lease of a call's voice session and how often its holder renews it, in seconds. */
  leaseSeconds: 6,
  renewSeconds: 2,
  /** The longest text one `meet.agent.say` takes, in characters. */
  sayCharacters: 4000,
} as const;

/** What must hold, by the requirement that says so. None is a setting. */
export const CALL_AGENT_BOUNDS = {
  /** From the end of a person's question to the agent's first sound, at the 95th percentile, with streaming engines (AGH-300). */
  turnP95Ms: 2500,
  /** The workspace's own share of that, everything but the engines and the pause that ends a turn (AGH-300). */
  ownShareP95Ms: 300,
  /** From a person's speech being detected to the agent's audio stopping, at the 95th percentile (AGH-301). */
  bargeP95Ms: 300,
  /** A caption's first words, and its final text after the speaker finished (AGH-303, VOI-050). */
  captionFirstMs: 1000,
  captionFinalMs: 1000,
  /** Take over, hold, stop and revocation (AGH-302, AGH-004). */
  stopSeconds: 5,
  /** Another worker takes the agent's endpoint over as the same participant (AGH-104, AGH-305). */
  takeoverSeconds: 10,
} as const;

/*
 * Captions (AGH-112, AGH-113).
 */

/** One piece of what was said on one microphone. A later caption of the same `id` replaces the earlier one until one is final. */
export interface Caption {
  /** Unique in the call, and the same for every text of one segment. */
  id: string;
  /** The participant whose track was heard: the speaker is the track's, never a guess from the voice (AGH-112). */
  participant: string;
  /** Set for what an agent said: marked as AI wherever it is shown, and no request to any agent (AGH-027, AGH-120). */
  agent?: true;
  /** The position of a final caption in the call, rising by one: what `meet.captions.list` is paged by. Absent until final. */
  position?: number;
  text: string;
  final: boolean;
  /** A language tag, where the engine says. */
  language?: string;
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

/*
 * Live messages: what the server tells every endpoint admitted to a call about listening, captions and the agent's
 * state, on the signaling connection, beside the `changes` of call-signaling.ts. They are hints, delivered at most
 * once and in order per connection; a client that reconnects reads the call's snapshot and `meet.captions.list`.
 */
export type CallLiveMessage =
  /** Hearing the room was turned on, or off (`listening` absent). */
  | { type: "listening"; listening?: ListeningState }
  | { type: "caption"; caption: Caption }
  | { type: "agent.state"; participant: string; state: AgentState; utterance?: string; reason?: string };

/** Server to client: live messages of one call, in order. A client ignores a `type` it does not know. */
export interface SignalingLive { version: number; event: "live"; callId: string; messages: CallLiveMessage[] }

const id = { type: "string", minLength: 1, maxLength: 64 } as const;
const time = { type: "integer", minimum: 0 } as const;

export const captionSchema = {
  type: "object", required: ["id", "participant", "text", "final", "startAt"], additionalProperties: false,
  properties: {
    id: { ...id, description: "Unique in the call; the same for every text of one segment." },
    participant: { ...id, description: "The participant whose track was heard." },
    agent: { const: true, description: "Present for what an agent said." },
    position: { type: "integer", minimum: 1, description: "The position of a final caption in the call: what meet.captions.list is paged by." },
    text: { type: "string", maxLength: CAPTION_LIMITS.textLength }, final: { type: "boolean" },
    language: { type: "string", minLength: 2, maxLength: 35, description: "A language tag, where the engine says." },
    startAt: { ...time, description: "When the segment started, in milliseconds since 1970." }, endAt: time,
  },
} as const satisfies JsonSchema;

export const callLiveMessageSchema = {
  oneOf: [
    { type: "object", required: ["type"], additionalProperties: false, properties: { type: { const: "listening" }, listening: listeningStateSchema } },
    { type: "object", required: ["type", "caption"], additionalProperties: false, properties: { type: { const: "caption" }, caption: captionSchema } },
    {
      type: "object", required: ["type", "participant", "state"], additionalProperties: false,
      properties: { type: { const: "agent.state" }, participant: id, state: { enum: [...agentStates] }, utterance: id, reason: { type: "string", maxLength: 200 } },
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
/** Milliseconds at the 50th and the 95th percentile. */
export const CALL_AGENT_TARGETS: Record<CallAgentStage, { p50: number; p95: number }> = {
  receive: { p50: 60, p95: 150 }, endpoint: { p50: 720, p95: 800 }, recognize: { p50: 300, p95: 1000 }, think: { p50: 600, p95: 1100 },
  synthesize: { p50: 250, p95: 500 }, play: { p50: 20, p95: 60 },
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
 * The workspace's own share of a turn (AGH-300): what is left of it once the pause that ended the person's turn and
 * the engines' own time are taken away. `undefined` for a turn without its whole time.
 */
export function ownShareMs(turn: Pick<CallAgentTurn, "stages">, engines: { recognizeMs: number; thinkMs: number; synthesizeMs: number }, pauseMs: number = CALL_AGENT_DEFAULTS.turnPauseMs): number | undefined {
  const whole = turn.stages.turn;
  return whole === undefined ? undefined : Math.max(0, whole - pauseMs - engines.recognizeMs - engines.thinkMs - engines.synthesizeMs);
}

/*
 * Capabilities (AGH-045). Meet registers them with its implementation: MA1 appoint, get, update, hold, resume and
 * stop; MA2 listening and captions; MA3 say. The ids are the requirements' proposals.
 */

const all = { channels: ["http", "mcp", "cli", "automation"], openWorld: false, module: "meet", version: 1, execution: "inline" } as const;
const call = { type: "string", minLength: 1, maxLength: 64, description: "The call's id, from meet.session.join, rtc.call.list or an rtc event." } as const;
const appointment = { type: "object", required: ["delegation"], properties: { delegation: agentDelegationSchema } } as const;
const hosts: CapabilityAct[] = [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }];
const only = { type: "object", required: ["call"], additionalProperties: false, properties: { call } } as const;
const noDevice = "A flow is not in a call: it has no device that hears or shows what a participant is given.";

export const callAgentCapabilities = {
  appoint: {
    ...all, id: "meet.agent.appoint", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"], when: "call" }, { act: "host", resource: "meet.meeting", target: "meeting", reaches: ["people"], when: "meeting" }, { act: "enable", resource: "copilot.agent" }],
    description: "Appoints your own Workspace Agent to host a meeting you host: name a running call, or a meeting, whose next call then gets the appointment when it starts. The agent joins as a co-host marked as an agent and stays when you close the page. It calls the capabilities on its free list without asking, asks you about those on its ask list and never calls those on its never list. Answers the appointment; appointing again answers the one in force.",
    input: {
      type: "object", additionalProperties: false, anyOf: [{ required: ["call"] }, { required: ["meeting"] }],
      properties: {
        call, meeting: { type: "string", minLength: 1, maxLength: 64, description: "The meeting's id, to appoint before its call starts." },
        series: { type: "boolean", description: "For a recurring meeting: appoint for every occurrence, each getting an appointment of its own when its call starts." },
        hear: { type: "boolean", description: "True to let the agent hear the room from the start, as meet.listening.set does." },
        lists: { ...delegationListsSchema, description: "The acts it does without asking, asks about and never does; the organization's lists when left out. Only stricter lists are taken." },
      },
    },
    output: appointment,
  },
  get: {
    ...all, id: "meet.agent.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "rtc.call", target: "call" }],
    description: "Answers the agent appointed to a call you take part in: the appointment with its lists and its end, the agent's participant, its state and whether it hears the room. Answers nothing under delegation when no agent is appointed.",
    input: only,
    output: { type: "object", properties: { delegation: agentDelegationSchema, participant: participantViewSchema, state: { enum: [...agentStates] }, listening: listeningStateSchema } },
  },
  update: {
    ...all, id: "meet.agent.update", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, acts: hosts,
    description: "Changes the appointed agent's lists, voice, language or whether it speaks only when named, as the one who appointed it. An act may be moved to a stricter list, never to a laxer one than the organization's. Name the revision read; a changed appointment is a conflict. Answers the appointment.",
    input: {
      type: "object", required: ["call", "revision"], additionalProperties: false,
      properties: {
        call, revision: { type: "integer", minimum: 1, description: "The appointment's revision as read with meet.agent.get." }, lists: delegationListsSchema,
        voice: { type: "string", minLength: 1, maxLength: 100, description: "A voice of the organization's speech model, by its name." },
        language: { type: "string", minLength: 2, maxLength: 35, description: "The language it speaks, as a tag; the meeting's when left out." },
        quiet: { type: "boolean", description: "True to have it speak only when named." },
      },
    },
    output: appointment,
  },
  hold: {
    ...all, id: "meet.agent.hold", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, acts: hosts,
    description: "Takes over from the agent appointed to a call, as a host or co-host: within five seconds it stops speaking and acting, what it had queued is dropped, and it goes on hearing and noting. It stays appointed until meet.agent.resume or meet.agent.stop. Answers the agent's state.",
    input: only, output: { type: "object", required: ["state"], properties: { state: { enum: [...agentStates] } } },
  },
  resume: {
    ...all, id: "meet.agent.resume", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, acts: hosts,
    description: "Lets the agent appointed to a call host again after it was held, as the one who appointed it. Answers the agent's state.",
    input: only, output: { type: "object", required: ["state"], properties: { state: { enum: [...agentStates] } } },
  },
  stop: {
    ...all, id: "meet.agent.stop", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, acts: hosts,
    description: "Stops the agent appointed to a call, as the one who appointed it, a host of the call or an administrator: its appointment ends, its next act is refused, and within five seconds it stops speaking and presenting and leaves the call. Answers the ended appointment.",
    input: only, output: appointment,
  },
  listen: {
    ...all, id: "meet.listening.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [...hosts, { act: "transcribe", resource: "rtc.call", target: "call", reaches: ["people"] }],
    description: "Turns the appointed agent's hearing of the whole room on or off, as the host of the call. While it is on, every unmuted track in the call is transcribed as a stream and everyone in the call is shown that the agent is listening. Refused where the organization forbids it. Answers the listening state, absent when off.",
    input: { type: "object", required: ["call", "on"], additionalProperties: false, properties: { call, on: { type: "boolean", description: "True to turn hearing on, false to turn it off." } } },
    output: { type: "object", properties: { listening: listeningStateSchema } },
  },
  captions: {
    ...all, channels: ["http", "mcp", "cli"], id: "meet.captions.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "participate", resource: "rtc.call", target: "call" }], leftOut: { automation: noDevice },
    description: "Turns live captions on or off for yourself in a call you are admitted to, where the organization turned captions on: your devices are then sent who said what as it is said. Nobody else is told. Answers whether captions are on for you.",
    input: { type: "object", required: ["call", "on"], additionalProperties: false, properties: { call, on: { type: "boolean", description: "True to receive captions, false to stop." } } },
    output: { type: "object", required: ["on"], properties: { on: { type: "boolean" } } },
  },
  captionList: {
    ...all, channels: ["http", "mcp", "cli"], id: "meet.captions.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "rtc.call", target: "call" }], leftOut: { automation: noDevice },
    description: "Lists the final captions of a call you are admitted to, oldest first, after a position: who spoke, by participant, the text and when. Captions exist while the room is heard or captions are on, and end with the call. Answers the captions and the position to ask after next.",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: {
        call, after: { type: "integer", minimum: 0, description: "The position of the last caption already read; 0 or left out for the start." },
        limit: { type: "integer", minimum: 1, maximum: CAPTION_LIMITS.page, description: "How many, 50 when left out." },
      },
    },
    output: { type: "object", required: ["captions", "position"], properties: { captions: { type: "array", items: captionSchema }, position: { type: "integer", minimum: 0 } } },
  },
  say: {
    ...all, channels: ["http", "cli"], id: "meet.agent.say", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "participate", resource: "rtc.call", target: "call", reaches: ["people"] }, { act: "spend", resource: "models.use" }],
    leftOut: {
      mcp: "No tool makes audio in a call: the capability that carries the agent's own voice is kept from outside agents, as starting a voice session is (VOI-042).",
      automation: "Not a step of flows: a flow has no place in a running call, and an appointed agent speaks by its own run.",
    },
    description: "Says a text aloud in a call as the agent appointed to it: the organization's speech model reads it and everyone in the call hears it, captioned and marked as AI. Only the appointed agent's own run, or its person, may. Answers the utterance's id once it is queued; the agent's state says when it speaks and when it was interrupted.",
    input: {
      type: "object", required: ["call", "text"], additionalProperties: false,
      properties: {
        call, text: { type: "string", minLength: 1, maxLength: CALL_AGENT_DEFAULTS.sayCharacters, description: "What to say, as plain text everyone in the call may hear." },
        language: { type: "string", minLength: 2, maxLength: 35, description: "The text's language as a tag; the appointment's when left out." },
        interrupt: { type: "boolean", description: "True to end what the agent is saying now and say this instead; otherwise it is said after." },
      },
    },
    output: { type: "object", required: ["utterance"], properties: { utterance: { ...id, description: "The utterance's id, as the agent's state names it." } } },
  },
} satisfies Record<string, CapabilityDefinition>;

const ref = { type: "string", description: "The call's id; read it with rtc.call.get." } as const;
const user = { type: "string", description: "The person's user id." } as const;
const event = (type: string, description: string, properties: Record<string, unknown>): EventDefinition =>
  ({ type, version: 1, description, resource: "rtc.call", data: { type: "object", required: ["call"], properties: { call: ref, ...properties } } });
const delegation = { type: "string", description: "The appointment's id; read it with meet.agent.get." } as const;
const agent = { type: "string", description: "The agent's account id." } as const;

/** Events refer to what changed and never carry speech: no caption and no text of what the agent said (AGH-046). */
export const callAgentEvents: EventDefinition[] = [
  event("meet.agent.appointed", "A host appointed their Workspace Agent to host a call, and it joined as a co-host marked as an agent.", {
    delegation, agent, by: user, expiresAt: { type: "integer", description: "When the appointment ends at the latest, in milliseconds since 1970." },
  }),
  event("meet.agent.updated", "The lists, the voice or the language of the agent appointed to a call were changed by the one who appointed it.", {
    delegation, agent, revision: { type: "integer", description: "The appointment's revision now." },
  }),
  event("meet.agent.held", "A host took over from the agent appointed to a call, or let it host again.", {
    delegation, agent, by: user, held: { type: "boolean", description: "True when it was held, false when it was resumed." },
  }),
  event("meet.agent.stopped", "The agent appointed to a call was stopped or its appointment ended: it acts and speaks no more and leaves the call.", {
    delegation, agent, by: user,
    reason: { type: "string", enum: ["stopped", "expired", "place_ended", "appointer_left", "agent_paused", "removed", "replaced"], description: "Why the appointment ended." },
  }),
  event("meet.listening.changed", "The host turned an agent's hearing of the whole room on or off; everyone in the call is shown it.", {
    on: { type: "boolean" }, agent: { type: "string", description: "The listening agent's participant id in the call." }, by: user,
  }),
];
