import { agentDelegationSchema, delegationListsSchema, type DelegationLists } from "./agent-delegation.ts";
import { listeningStateSchema, participantViewSchema, type ListeningState, type Transitions } from "./call.ts";
import type { CapabilityAct, CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * The agent in a call (MA1 to MA3; docs/design/agent-host.md, sections 2, 4, 7, 8 and 11): what the RTC module, the
 * Copilot module, Meet's page, the native apps and programs say to each other about a Workspace Agent that joined a
 * call as a participant, hears the room and speaks. The participant kind and the listening state are in call.ts,
 * the appointment is an agent delegation (agent-delegation.ts), and the service that carries the audio has its
 * protocol in agent-voice-service.ts. Nothing here is registered by a module yet.
 *
 * - The host appoints their own agent to one call (`rtc.agent.appoint`), turns on listening to the whole room
 *   (`rtc.listening.set`), and stops the agent (`rtc.agent.stop`). Everyone in the call sees each of these.
 * - Captions and the agent's speech state are live messages of the call's signaling connection, to the endpoints
 *   admitted to the call and nobody else. A caption carries what a person said, so it is never an event: it is not
 *   on the outbox, reaches no flow and no outside subscriber, and is not in the audit.
 * - What the agent says is a capability call like its other acts (`rtc.agent.say`), so that the rules, its person's
 *   access, the appointment and the audit hold for speech as for a mute.
 */

/** The client kind of the agent's endpoint, which no signaling connection backs. MA1 adds it to an endpoint's kinds. */
export const AGENT_CLIENT_KIND = "agent";

/**
 * The lists a hosting appointment starts with (the owner, 2026-12-04): free are speaking, stopping a source, admitting,
 * lowering hands and in-call messages; asked about first is what a person cannot put right by turning something on
 * again. An organization narrows them (`rtc.agentHostingActs`); later packages add their acts through HOST_ACTS.
 */
export const HOSTING_LISTS: DelegationLists = {
  free: ["rtc.agent.say", "rtc.agent.silence", "rtc.participant.restrict", "rtc.participant.admit", "rtc.hand.lower", "meet.message.post"],
  ask: ["rtc.participant.remove", "rtc.call.end", "rtc.call.update", "recording.recording.start", "recording.recording.stop"],
};

/**
 * The numbers of the agent in a call. Each is a setting administrators change. `turnSilenceMs` is the silence of the
 * example in OpenAI's voice activity detection guide; `followSeconds` is how long the agent's name arms the next
 * utterance in Meet today; the others have no published default and are ours, to be measured by MA3.
 */
export const CALL_AGENT_DEFAULTS = {
  /** The longest a hosting appointment lasts, in minutes (`rtc.agentHostingMinutes`). */
  hostingMinutes: 480,
  /** The lease of a call's agent session, and how often its holder renews it (`rtc.agentLeaseSeconds`). */
  leaseSeconds: 6,
  renewSeconds: 2,
  /** The stop's bound: the media authorization lease (`rtc.mediaLeaseSeconds`). */
  stopSeconds: 5,
  /** The silence after voice that ends a turn (`copilot.callTurnSilenceMs`). */
  turnSilenceMs: 500,
  /** How long a person's voice lasts before it interrupts the agent (`copilot.callBargeInMs`). */
  bargeInMs: 300,
  /** How long after the agent's name or its own question the next utterance is taken as for it (`copilot.callFollowSeconds`). */
  followSeconds: 10,
  /** How long final captions are kept after the call ends, in minutes (`rtc.captionKeepMinutes`). */
  captionKeepMinutes: 0,
  /** The longest text one `rtc.agent.say` takes, in characters. */
  sayCharacters: 4000,
} as const;

/*
 * Captions.
 */

/** One piece of what a participant said. A later caption of the same `id` replaces the earlier one until one is final. */
export interface Caption {
  /** Unique in the call, and the same for every text of one segment. */
  id: string;
  /** The participant whose microphone was heard: who spoke is the microphone's, never a guess from the voice. */
  participant: string;
  /** The position of a final caption in the call, rising by one: what `rtc.caption.list` is paged by. Absent until final. */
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
 * The agent's speech state, which moves its face. `hearing`: someone speaks and the agent listens. `thinking`: a turn
 * was taken as for it and a run works. `speaking`: its voice is in the call.
 */
export const agentSpeechStates = ["idle", "hearing", "thinking", "speaking"] as const;
export type AgentSpeechState = (typeof agentSpeechStates)[number];
export const agentSpeechTransitions: Transitions<AgentSpeechState> = {
  idle: ["hearing", "thinking", "speaking"],
  hearing: ["idle", "thinking"],
  thinking: ["idle", "hearing", "speaking"],
  // Barge-in: a person's voice takes the agent from speaking back to hearing.
  speaking: ["idle", "hearing", "thinking"],
};

/*
 * Live messages: what the server tells every endpoint admitted to a call about listening, captions and the agent's
 * speech, on the signaling connection, beside the `changes` of call-signaling.ts. They are hints, delivered at most
 * once and in order per connection; a client that reconnects reads the call's snapshot and `rtc.caption.list`.
 */
export type CallLiveMessage =
  /** Listening was turned on, or off (`listening` absent). */
  | { type: "listening"; listening?: ListeningState }
  | { type: "caption"; caption: Caption }
  | { type: "agent.speech"; participant: string; state: AgentSpeechState; utterance?: string };

/** Server to client: live messages of one call, in order. A client ignores a `type` it does not know. */
export interface SignalingLive { version: number; event: "live"; callId: string; messages: CallLiveMessage[] }

const id = { type: "string", minLength: 1, maxLength: 64 } as const;
const time = { type: "integer", minimum: 0 } as const;

export const captionSchema = {
  type: "object", required: ["id", "participant", "text", "final", "startAt"], additionalProperties: false,
  properties: {
    id: { ...id, description: "Unique in the call; the same for every text of one segment." },
    participant: { ...id, description: "The participant whose microphone was heard." },
    position: { type: "integer", minimum: 1, description: "The position of a final caption in the call: what rtc.caption.list is paged by." },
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
      properties: { type: { const: "agent.speech" }, participant: id, state: { enum: [...agentSpeechStates] }, utterance: id },
    },
  ],
} as const satisfies JsonSchema;

export const signalingLiveSchema = {
  type: "object", required: ["version", "event", "callId", "messages"],
  properties: { version: { type: "integer" }, event: { const: "live" }, callId: id, messages: { type: "array", items: { type: "object", required: ["type"] } } },
} as const satisfies JsonSchema;

/*
 * The latency record (section 4): the stages of one turn, each a histogram on the metrics endpoint and a field of the
 * turn's record. The targets are ours until MA3 measures them; tests assert that stages are recorded, not their values.
 */
export const callAgentStages = ["receive", "endpoint", "recognize", "think", "synthesize", "play", "turn", "barge"] as const;
export type CallAgentStage = (typeof callAgentStages)[number];
/** Milliseconds at the 50th and the 95th percentile. */
export const CALL_AGENT_TARGETS: Record<CallAgentStage, { p50: number; p95: number }> = {
  receive: { p50: 80, p95: 200 }, endpoint: { p50: 550, p95: 900 }, recognize: { p50: 300, p95: 1200 }, think: { p50: 700, p95: 1800 },
  synthesize: { p50: 300, p95: 800 }, play: { p50: 30, p95: 80 }, turn: { p50: 1800, p95: 3500 }, barge: { p50: 350, p95: 500 },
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

/*
 * Capabilities. The RTC module registers them with its implementation (MA1: appoint, get, change, stop; MA2:
 * listening and captions; MA3: say and silence).
 */

const all = { channels: ["http", "mcp", "cli", "automation"], openWorld: false, module: "rtc", version: 1, execution: "inline" } as const;
const programs = { ...all, channels: ["http", "mcp", "cli"] } as const;
const call = { type: "string", minLength: 1, maxLength: 64, description: "The call's id, from rtc.call.list, an rtc event or the module that started it." } as const;
const appointment = { type: "object", required: ["delegation"], properties: { delegation: agentDelegationSchema } } as const;
const hosts: CapabilityAct[] = [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }];

export const callAgentCapabilities = {
  appoint: {
    ...all, id: "rtc.agent.appoint", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [...hosts, { act: "enable", resource: "copilot.agent" }],
    description: "Appoints your own Workspace Agent to host a call you host. The agent joins as a participant marked as an agent and stays when you close the page. It may call the capabilities on its free list on this call without asking and asks you about those on its ask list. Answers the appointment; appointing again answers the one in force.",
    input: {
      type: "object", required: ["call"], additionalProperties: false,
      properties: {
        call, minutes: { type: "integer", minimum: 1, maximum: 1440, description: "How long it lasts at most; the organization's longest when left out. It ends with the call." },
        lists: { ...delegationListsSchema, description: "The acts it may do without asking and those it asks about; the organization's lists when left out. Only narrower lists are taken." },
      },
    },
    output: appointment,
  },
  get: {
    ...all, id: "rtc.agent.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "rtc.call", target: "call" }],
    description: "Answers the agent appointed to a call you take part in: the appointment with its lists and its end, the agent's participant and whether it listens to the room. Answers nothing under delegation when no agent is appointed.",
    input: { type: "object", required: ["call"], additionalProperties: false, properties: { call } },
    output: { type: "object", properties: { delegation: agentDelegationSchema, participant: participantViewSchema, listening: listeningStateSchema } },
  },
  change: {
    ...all, id: "rtc.agent.change", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, acts: hosts,
    description: "Changes the lists of the agent appointed to a call, as the one who appointed it: an act may be moved from free to ask or taken away, never made free beyond the organization's lists. Name the revision read; a changed appointment is a conflict.",
    input: {
      type: "object", required: ["call", "lists", "revision"], additionalProperties: false,
      properties: { call, lists: delegationListsSchema, revision: { type: "integer", minimum: 1, description: "The appointment's revision as read with rtc.agent.get." } },
    },
    output: appointment,
  },
  stop: {
    ...all, id: "rtc.agent.stop", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, acts: hosts,
    description: "Stops the agent appointed to a call, as a host or co-host of the call or as the agent's own person: its appointment ends, its next act is refused, and it stops speaking, hearing and leaves the call within five seconds. Answers the ended appointment.",
    input: { type: "object", required: ["call"], additionalProperties: false, properties: { call } },
    output: appointment,
  },
  listen: {
    ...all, id: "rtc.listening.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [...hosts, { act: "transcribe", resource: "rtc.call", target: "call", reaches: ["people"] }],
    description: "Turns the appointed agent's listening to the whole room on or off, as a host of the call. While it is on, every microphone in the call is recognized as speech, captions are shown, and everyone in the call sees that the agent listens. Answers the listening state, absent when off.",
    input: { type: "object", required: ["call", "on"], additionalProperties: false, properties: { call, on: { type: "boolean", description: "True to turn listening on, false to turn it off." } } },
    output: { type: "object", properties: { listening: listeningStateSchema } },
  },
  captions: {
    ...programs, id: "rtc.caption.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "rtc.call", target: "call" }],
    leftOut: { automation: "Not a step of flows: captions exist only while a call runs and are read by someone who is in it." },
    description: "Lists the final captions of a call you are admitted to, oldest first, after a position: who spoke, by participant, the text and when. Captions exist while an agent listens and end with the call. Answers the captions and the position to ask after next.",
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
    ...programs, id: "rtc.agent.say", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "participate", resource: "rtc.call", target: "call", reaches: ["people"] }, { act: "spend", resource: "models.use" }],
    leftOut: { automation: "Not a step of flows yet: a flow has no place in a running call until hosting by the agenda gives it one." },
    description: "Says a text aloud in a call as the agent appointed to it: the organization's speech model reads it and everyone in the call hears it. Only the appointed agent, or its person, may. Answers the utterance's id once it is queued; the rtc.agent.spoke event says when it ended and whether it was interrupted.",
    input: {
      type: "object", required: ["call", "text"], additionalProperties: false,
      properties: {
        call, text: { type: "string", minLength: 1, maxLength: CALL_AGENT_DEFAULTS.sayCharacters, description: "What to say, as plain text everyone in the call may hear." },
        language: { type: "string", minLength: 2, maxLength: 35, description: "The text's language as a tag; the meeting's caption language when left out." },
        interrupt: { type: "boolean", description: "True to end what the agent is saying now and say this instead; otherwise it is said after." },
      },
    },
    output: { type: "object", required: ["utterance"], properties: { utterance: { ...id, description: "The utterance's id, as rtc.agent.spoke names it." } } },
  },
  silence: {
    ...all, id: "rtc.agent.silence", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] }, acts: hosts,
    description: "Ends what the agent appointed to a call is saying now and drops what it had queued to say, as a host of the call. The agent stays appointed and goes on listening. Answers how many milliseconds of the utterance were played.",
    input: { type: "object", required: ["call"], additionalProperties: false, properties: { call } },
    output: { type: "object", required: ["playedMs"], properties: { utterance: id, playedMs: { type: "integer", minimum: 0 } } },
  },
} satisfies Record<string, CapabilityDefinition>;

const ref = { type: "string", description: "The call's id; read it with rtc.call.get." } as const;
const user = { type: "string", description: "The person's user id." } as const;
const event = (type: string, description: string, properties: Record<string, unknown>): EventDefinition =>
  ({ type, version: 1, description, resource: "rtc.call", data: { type: "object", required: ["call"], properties: { call: ref, ...properties } } });
const delegation = { type: "string", description: "The appointment's id; read it with rtc.agent.get." } as const;
const agent = { type: "string", description: "The agent's account id." } as const;

/** Events refer to what changed and never carry speech: no caption and no text of what the agent said. */
export const callAgentEvents: EventDefinition[] = [
  event("rtc.agent.appointed", "A host appointed their Workspace Agent to host a call, and it joined as a participant.", {
    delegation, agent, by: user, expiresAt: { type: "integer", description: "When the appointment ends at the latest, in milliseconds since 1970." },
  }),
  event("rtc.agent.changed", "The lists of acts of the agent appointed to a call were changed by the one who appointed it.", {
    delegation, agent, revision: { type: "integer", description: "The appointment's revision now." },
  }),
  event("rtc.agent.stopped", "The agent appointed to a call was stopped or its appointment ended: it acts, hears and speaks no more and leaves the call.", {
    delegation, agent, by: user,
    reason: { type: "string", enum: ["stopped", "expired", "place_ended", "appointer_left", "agent_paused", "removed", "replaced"], description: "Why the appointment ended." },
  }),
  event("rtc.call.listening", "A host turned an agent's listening to the whole room on or off; everyone in the call is shown it.", {
    on: { type: "boolean" }, agent: { type: "string", description: "The listening agent's participant id in the call." }, by: user,
  }),
  event("rtc.agent.spoke", "The agent appointed to a call finished saying something, or was interrupted. The text is not part of the event.", {
    agent, utterance: { type: "string", description: "The utterance's id, as rtc.agent.say answered it." },
    playedMs: { type: "integer", description: "How many milliseconds of it were played into the call." },
    interrupted: { type: "boolean", description: "Whether a person's voice, a host or a stop ended it before its end." },
  }),
];
