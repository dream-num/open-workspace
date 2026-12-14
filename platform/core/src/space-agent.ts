import { agentDelegationSchema, type DelegatedAct } from "./agent-delegation.ts";
import { AGENT_NAME_MAX, agentFaceSchema, type AgentFace, type AgentOwnerBadge } from "./agent-face.ts";
import type { CapabilityAct, CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import { activitySkillRefSchema, ROLE_INSTRUCTIONS_LIMIT, roleSkillSummarySchema, type ActivitySkillRef } from "./skills.ts";

/*
 * The space agent (CA1; requirements-agent-host, AGH-200 to AGH-204; docs/design/agent-host.md, section 10): an agent
 * a manager of a Chat space appoints to that space. Its appointment is an agent delegation of the place
 * `chat.conversation`, kept by Chat. It is written here because Chat keeps it, Copilot runs the agent, Admin sets the
 * policy and the limits, and none of them imports another. Nothing here is registered by a module yet.
 *
 * - Whose agent (AGH-002): the appointing manager's own Workspace Agent, or the organization's agent in the spaces
 *   its administrators give it. A space has one; direct, group and encrypted conversations have none (AGH-200).
 * - `mentioned`, the default: the agent acts only on a member's message that mentions it, and posts nothing
 *   unprompted. `managed`, turned on by a manager: it also answers and does its duties without being mentioned (the
 *   owner, 2026-12-04; AGH-202).
 * - In either mode a public answer uses only what every member of the space may read (audience.ts, AGH-010). A mode
 *   and a source list never widen that.
 */

/**
 * The acts the role `spaceAgent` is offered (agent-delegation.ts), by the owner's answer of 2026-12-04 and AGH-227.
 * It posts in the space. What affects others is a proposal: for this role "ask" is a request any one manager of the
 * space decides, not the appointer alone. Never, whatever managed mode's rules say: removing a member, removing
 * another's message, changing the space's settings, managers or guests, adding an app, granting access to a file
 * other than by posting its card, and anything on its own appointment or mode. The packages CA3 to CA7 add their acts
 * (pins, join requests, polls) with their own lists.
 */
export const SPACE_ROLE_ACTS = [
  { capability: "chat.message.send", starts: "free", most: "free" },
  // The public answer in a thread (CA2, AGH-210): the role's alone, since only an appointed agent answers for the space.
  { capability: "chat.agent.answer", starts: "free", most: "free", only: true },
  // Summaries (CA5, AGH-241, AGH-242): the digest, posted in managed mode or sent in private, and a thread's conclusion. The role's alone.
  { capability: "chat.agent.digest", starts: "free", most: "free", only: true },
  { capability: "chat.agent.conclude", starts: "free", most: "free", only: true },
  // To-dos (CA4, AGH-230, AGH-232, AGH-233): proposing a commitment to its owner, reminding in the thread, and the weekly open list. The role's alone.
  { capability: "chat.agent.todos.propose", starts: "free", most: "free", only: true },
  { capability: "chat.agent.todos.remind", starts: "free", most: "free", only: true },
  { capability: "chat.agent.todos.weekly", starts: "free", most: "free", only: true },
  // The decision log (CA5, AGH-243): appending a decision is a proposal to the managers until they set it to "do" (AGH-227).
  { capability: "chat.agent.decision", starts: "ask", most: "free", only: true },
  // Managing the group (CA3, AGH-220 to AGH-227): welcome starts on "do"; pin, unpin and admitting on a join request start as proposals.
  { capability: "chat.agent.welcome", starts: "free", most: "free", only: true },
  { capability: "chat.message.pin", starts: "ask", most: "free" },
  { capability: "chat.message.unpin", starts: "ask", most: "free" },
  { capability: "chat.join.admit", starts: "ask", most: "free", only: true, guarded: "The person matches the space's written admission group rule; otherwise a manager decides." },
  { capability: "chat.message.remove", starts: "ask", most: "free", guarded: "The message is the agent's own; another's is never removed by the agent." },
  { capability: "chat.member.add", starts: "ask", most: "ask", guarded: "The person is a member of the organization; a guest is never added by the agent." },
  { capability: "chat.member.remove", starts: "never", most: "never" },
  { capability: "chat.member.update", starts: "never", most: "never" },
  { capability: "chat.conversation.update", starts: "never", most: "never" },
  { capability: "chat.conversation.delete", starts: "never", most: "never" },
  { capability: "chat.file.grant", starts: "never", most: "never" },
  { capability: "chat.agent.appoint", starts: "never", most: "never" },
  { capability: "chat.agent.update", starts: "never", most: "never" },
  { capability: "chat.agent.mode.set", starts: "never", most: "never" },
  // Confirming a space meeting sends calendar invitations to guests: the asker confirms in person, never the agent (AGH-251, AGP-031).
  { capability: "chat.meeting.confirm", starts: "never", most: "never" },
  // Asynchronous work (CA7, AGH-260 to AGH-262, AGH-227): polls, surveys and stand-up runs are free; changing the stand-up configuration is a manager setting (never).
  { capability: "chat.poll.create", starts: "free", most: "free" },
  { capability: "chat.poll.close", starts: "free", most: "free" },
  { capability: "chat.poll.remind", starts: "free", most: "free" },
  { capability: "chat.survey.create", starts: "free", most: "free" },
  { capability: "chat.survey.close", starts: "free", most: "free" },
  { capability: "chat.standup.run", starts: "free", most: "free" },
  { capability: "chat.standup.compile", starts: "free", most: "free" },
  { capability: "chat.standup.set", starts: "never", most: "never" },
] as const satisfies readonly DelegatedAct[];
/** Capabilities that refuse a caller that names an agent (`namesAgent`): no agent appoints itself, changes its duties or turns managed mode on. */
export const SPACE_REFUSES_AGENTS = ["chat.agent.appoint", "chat.agent.update", "chat.agent.mode.set"] as const;

export const spaceAgentModes = ["mentioned", "managed"] as const;
export type SpaceAgentMode = (typeof spaceAgentModes)[number];

/**
 * What the managers turn on for the space's agent, each on its own (AGH-201). A duty is done by the package that
 * builds it: `answering` CA2, `welcoming` and `housekeeping` CA3, `todos` CA4, `summaries` CA5, `meetings` CA6,
 * `polls` and `standups` CA7. A duty nobody built yet is kept and does nothing.
 */
export const spaceAgentDuties = ["answering", "welcoming", "housekeeping", "todos", "summaries", "meetings", "polls", "standups"] as const;
export type SpaceAgentDuty = (typeof spaceAgentDuties)[number];

/** A source the agent may use besides the space's own messages and files: a folder, a file, a site or a knowledge source (AGH-201). */
export const spaceSourceTypes = ["drive.folder", "drive.file", "sites.site", "knowledge.source"] as const;
export interface SpaceAgentSource {
  type: (typeof spaceSourceTypes)[number];
  id: string;
  /** The source's name, given only to a reader who may open it (the lead's reading, 2026-12-04). */
  name?: string;
  /** Set for a reader who may not open it: a restricted entry, as a file card they cannot open is (CHAT-040). */
  restricted?: true;
  /** How many current members cannot open it, told to the space's managers alone; above zero it is not used in public (AGH-010). */
  unreadableBy?: number;
}

/** A person the managers name for a topic, by user id: the agent hands a question on that topic over to them once (AGH-213). */
export interface SpaceAgentContact { topic: string; person: string }

/** How the agent welcomes new members (AGH-220): an optional greeting and where to start. */
export interface SpaceAgentWelcome { intro?: string; startHere?: string }

/** Another space where off-topic questions on a topic belong (AGH-223). */
export interface SpaceAgentRoute { conversation: string; topic: string; name?: string }

/** One act's rule in managed mode, as a manager sets it (AGH-227). */
export interface SpaceAgentActRule { capability: string; ruling: "free" | "ask" | "never" }

/** One act of the space agent's managed-mode rules table, with what it may be moved to (AGH-227, AGH-030). */
export interface SpaceAgentActView {
  capability: string;
  ruling: "free" | "ask" | "never";
  starts: "free" | "ask" | "never";
  most: "free" | "ask" | "never";
  guarded?: string;
  policy?: { key: string; level: string; locked?: { level: string; reason: string } };
}

export interface SpaceAgentView {
  conversation: string;
  /** The appointing manager's own agent, by its agent account, or the organization's, by its service account. */
  agent: { kind: "personal" | "organization" | "space"; id: string; name: string; person?: string; face?: AgentFace; owner?: AgentOwnerBadge };
  mode: SpaceAgentMode;
  /** The duties turned on. */
  duties: SpaceAgentDuty[];
  sources: SpaceAgentSource[];
  /** The tone it writes in, in the managers' words. */
  tone?: string;
  /** The managing skill active for this space (shipped Manage a space or organization-published version; AGH-020, AGH-021). */
  skill?: ActivitySkillRef;
  /** Explicitly chosen organization skill id, when pinned instead of inheriting the organization default. */
  skillId?: string;
  /** Extra space-specific instructions added by the space's managers (instructions only; never widens permissions; AGH-021). */
  instructions?: string;
  /** Who answers what, kept by the managers: whom the agent names when its sources do not answer (AGH-213). */
  contacts?: SpaceAgentContact[];
  /** The space's written rules, shown in welcomes and checked for private violation flags to managers (AGH-220, AGH-225). */
  rules?: string[];
  /** Optional greeting and where-to-start guidance sent with the space's rules when new members join (AGH-220). */
  welcome?: SpaceAgentWelcome;
  /** Other spaces to suggest once when an off-topic question arrives (AGH-223). */
  relatedSpaces?: SpaceAgentRoute[];
  /** Optional organization group ids whose active members match the space's admission rule for join requests (AGH-221). */
  admitGroups?: string[];
  /** The managed-mode rules table: each act's current ruling and its strictest/laxest bounds (AGH-227). */
  acts?: SpaceAgentActView[];
  appointedBy: string;
  appointedAt: number;
  /** When the appointment ends unless renewed, in milliseconds since 1970; absent for one that lasts until revoked. */
  expiresAt?: number;
  /** Raised by every change. */
  revision: number;
}

/**
 * What keeps a managed agent from flooding a space, from the requirements' settings and defaults (section 8; AGH-032,
 * AGH-212). Each is a setting administrators change, and a manager within what they allow; all are reasoned, since
 * Google publishes none.
 */
export const MANAGED_DEFAULTS = {
  /** How long people are left to answer before an unprompted answer, in seconds. */
  waitSeconds: 120,
  /** The most unprompted messages of the agent in one space, in an hour and in a day. */
  perHour: 6,
  perDay: 30,
  /** Unprompted replies in one thread before a person writes again. */
  perThread: 1,
  /** A space's appointment lasts 90 days, among the durations of AGP-032 (AGH-003). */
  appointmentDays: 90,
  /** Joins within this many seconds are welcomed in one message: 600 (10 minutes; AGH-220, section 8). */
  welcomeBatchSeconds: 600,
  /** Days without reading or posting before a member is counted inactive (AGH-226, section 8). */
  inactiveDays: 90,
} as const;

/** What the rules know of a message before any model is asked (AGH-306). */
export interface ManagedMessage {
  author: "person" | "agent" | "app";
  /** An edit of an earlier message, or a notice the workspace wrote. */
  edited?: boolean;
  notice?: boolean;
  encrypted?: boolean;
  /** It mentions the agent, which the mentioned mode acts on already. */
  mentionsAgent?: boolean;
  /** It is addressed to a named person, by a mention (AGH-212). */
  addressed?: boolean;
  /** A person answered in the thread since it was written. */
  answered?: boolean;
  /** A member told the agent to stay out of this thread, or not to address them (AGH-203, AGH-212). */
  declined?: boolean;
  /** Unprompted replies of the agent in the thread since a person last wrote. */
  repliesInThread?: number;
}
export const managedSkips = ["mode", "author", "encrypted", "notice", "edited", "mentioned", "addressed", "declined", "answered", "thread", "hour", "day"] as const;
export type ManagedSkip = (typeof managedSkips)[number];
export type ManagedLimits = { perHour: number; perDay: number; perThread: number };

/**
 * Why a message wakes no unprompted run of a managed agent, by the rules alone, or `undefined` when the next step may
 * ask: rules come before any model (WSA-014, AGH-306), and a message an agent or an app posted starts nothing
 * (AGH-027). `given` are the times of the unprompted messages the agent posted in this space.
 */
export function managedSkip(agent: Pick<SpaceAgentView, "mode" | "duties">, message: ManagedMessage, given: readonly number[], now: number,
  limits: ManagedLimits = MANAGED_DEFAULTS): ManagedSkip | undefined {
  if (agent.mode !== "managed" || !agent.duties.length) return "mode";
  if (message.author !== "person") return "author";
  if (message.encrypted) return "encrypted";
  if (message.notice) return "notice";
  if (message.edited) return "edited";
  if (message.mentionsAgent) return "mentioned";
  if (message.addressed) return "addressed";
  if (message.declined) return "declined";
  if (message.answered) return "answered";
  if ((message.repliesInThread ?? 0) >= limits.perThread) return "thread";
  const since = (ms: number) => given.filter((at) => at > now - ms && at <= now).length;
  if (since(3_600_000) >= limits.perHour) return "hour";
  if (since(86_400_000) >= limits.perDay) return "day";
  return undefined;
}

const id = { type: "string", minLength: 1, maxLength: 200 } as const;
const conversation = { ...id, description: "The space's conversation id, from chat.conversation.list." } as const;
const duties = { type: "array", uniqueItems: true, items: { enum: [...spaceAgentDuties] }, description: "The duties turned on; the others are off." } as const;
const source = {
  type: "object", required: ["type", "id"], additionalProperties: false,
  properties: {
    type: { enum: [...spaceSourceTypes] }, id, name: { ...id, description: "Its name, for a reader who may open it." },
    restricted: { const: true, description: "Present for a reader who may not open it." },
    unreadableBy: { type: "integer", minimum: 0, description: "How many current members cannot open it, told to managers alone; above zero it is not used in public." },
  },
} as const;
/** How many files, folders and other sources a space's agent may be given. */
export const SPACE_AGENT_SOURCES_MAX = 50;
const sources = { type: "array", maxItems: SPACE_AGENT_SOURCES_MAX, items: source, description: "What it may use besides the space's own messages and files." } as const;
const assistantIdentity = {
  displayName: { type: "string", maxLength: AGENT_NAME_MAX, description: "Dedicated assistant only. Leave empty to restore its localized default name." },
  face: agentFaceSchema,
} as const;
const tone = { type: "string", maxLength: 500, description: "The tone it writes in, in the managers' words." } as const;
const skillInput = { type: "string", maxLength: 100, description: "Chosen organization managing skill id, or empty string to inherit the organization default or shipped Manage a space skill." } as const;
const instructionsInput = { type: "string", maxLength: ROLE_INSTRUCTIONS_LIMIT, description: "Extra instructions added by the space's managers (instructions only; never widens what the agent may do)." } as const;
const contacts = {
  type: "array", maxItems: 50, description: "Who answers what: the person the agent names, once, for a question on the topic that its sources do not answer.",
  items: { type: "object", required: ["topic", "person"], additionalProperties: false, properties: { topic: { type: "string", minLength: 1, maxLength: 100 }, person: { ...id, description: "A member of the space, by user id." } } },
} as const;
const rules = {
  type: "array", maxItems: 20, description: "Written rules of the space, shared with new members when welcoming and checked when flagging violations to managers.",
  items: { type: "string", minLength: 1, maxLength: 500 },
} as const;
const welcome = {
  type: "object", additionalProperties: false, description: "Optional greeting note and where-to-start instructions sent when new members join.",
  properties: {
    intro: { type: "string", maxLength: 500, description: "Optional opening line for welcome messages." },
    startHere: { type: "string", maxLength: 1000, description: "Where new members should start in this space." },
  },
} as const;
const relatedSpaces = {
  type: "array", maxItems: 30, description: "Other spaces the agent suggests once when an off-topic question matches their topic.",
  items: { type: "object", required: ["conversation", "topic"], additionalProperties: false, properties: {
    conversation, topic: { type: "string", minLength: 1, maxLength: 200 }, name: { type: "string", maxLength: 200 },
  } },
} as const;
const admitGroups = {
  type: "array", maxItems: 20, uniqueItems: true, description: "Optional organization group ids whose active non-guest members match the space's admission rule for join requests.",
  items: id,
} as const;
const actRules = {
  type: "array", maxItems: 50, description: "Managed-mode rules for the agent's acts: move an act between free (do), ask (propose) and never (off), within what the role allows.",
  items: { type: "object", required: ["capability", "ruling"], additionalProperties: false, properties: {
    capability: { type: "string", minLength: 1, maxLength: 120 }, ruling: { enum: ["free", "ask", "never"] },
  } },
} as const;
const actView = {
  type: "object", required: ["capability", "ruling", "starts", "most"], additionalProperties: false,
  properties: {
    capability: { type: "string" }, ruling: { enum: ["free", "ask", "never"] },
    starts: { enum: ["free", "ask", "never"] }, most: { enum: ["free", "ask", "never"] },
    guarded: { type: "string" },
    policy: {
      type: "object", required: ["key", "level"], additionalProperties: false,
      properties: {
        key: { type: "string" }, level: { type: "string" },
        locked: { type: "object", required: ["level", "reason"], additionalProperties: false, properties: { level: { type: "string" }, reason: { type: "string" } } },
      },
    },
  },
} as const;

export const spaceAgentViewSchema = {
  type: "object", required: ["conversation", "agent", "mode", "duties", "sources", "appointedBy", "appointedAt", "revision"], additionalProperties: false,
  properties: {
    conversation,
    agent: {
      type: "object", required: ["kind", "id", "name"], additionalProperties: false,
      properties: { kind: { enum: ["personal", "organization", "space"], description: "personal: the appointing manager's own agent; organization: the organization's agent. space: this space's own agent." }, id, name: id, person: id, face: agentFaceSchema },
    },
    mode: { enum: [...spaceAgentModes], description: "mentioned: it acts only when mentioned. managed: it also answers and does its duties by itself." },
    duties, sources, tone, skill: activitySkillRefSchema, skillId: { type: "string", maxLength: 100 }, instructions: instructionsInput,
    contacts, rules, welcome, relatedSpaces, admitGroups,
    acts: { type: "array", items: actView, description: "The managed-mode rules table for this appointment." },
    appointedBy: { ...id, description: "The manager who appointed it, by user id." },
    appointedAt: { type: "integer", minimum: 0 }, expiresAt: { type: "integer", minimum: 0 }, revision: { type: "integer", minimum: 1 },
  },
} as const satisfies JsonSchema;

/**
 * The agents a space can be given, told to a manager who may appoint (AGH-002): their own Workspace Agent where they
 * have one, and the organization's agents its administrators gave this space. Nobody else is told, and no other
 * account is ever named.
 */
export interface SpaceAgentOffers {
  space?: { id: string; name: string };
  own?: { id: string; name: string; face?: AgentFace };
  organization: { id: string; name: string; face?: AgentFace }[];
}
const offeredAgent = { type: "object", required: ["id", "name"], additionalProperties: false, properties: { id, name: id, face: agentFaceSchema } } as const;
export const spaceAgentOffersSchema = {
  type: "object", required: ["organization"], additionalProperties: false,
  description: "For a manager who may appoint: the agents this space can be given. Absent for everyone else.",
  properties: {
    space: { ...offeredAgent, description: "A dedicated agent for this space with no external credentials." },
    own: { ...offeredAgent, description: "Your own Workspace Agent, where you have one that is not paused." },
    organization: { type: "array", items: offeredAgent, description: "The organization's agents its administrators gave this space, each by its service account id." },
  },
} as const satisfies JsonSchema;

const all = { channels: ["http", "mcp", "cli", "automation"], openWorld: false, module: "chat", version: 1, execution: "inline", requires: { scopes: ["write"] } } as const;
const manages: CapabilityAct[] = [{ act: "manage_access", resource: "chat.conversation", target: "conversation", reaches: ["people"] }];
/**
 * Appointing, changing, switching and stopping a space's agent are a person's own acts, made in person (AGH-002,
 * AGH-013): Chat refuses every app, and the command line signs in as an app, so it does not offer them (the lead,
 * 2026-12-04).
 */
const inPerson = {
  channels: ["http", "mcp", "automation"],
  leftOut: { cli: "An app never appoints, changes or stops a space's agent, and the command line signs in as an app. A manager does it in person, on the page or through a flow." },
} as const;
const inPersonSentence = " An app never does it: a person does it in person, on the page or through a flow.";
const answer = { type: "object", required: ["agent"], properties: { agent: spaceAgentViewSchema, delegation: agentDelegationSchema } } as const;
const revision = { type: "integer", minimum: 1, description: "The appointment's revision as read with chat.agent.get." } as const;

/** The ids are the requirements' proposals (AGH-045). Chat registers them with its implementation (CA1). */
export const spaceAgentCapabilities = {
  appoint: {
    ...all, ...inPerson, id: "chat.agent.appoint", kind: "command", effect: "write", idempotent: true, acts: [...manages, { act: "enable", resource: "copilot.agent" }],
    description: "Appoints an agent to a Chat space, as a manager of the space: a dedicated agent for this space, your own Workspace Agent, or the organization's agent where its administrators offer it to this space. It starts in the mode mentioned, acting only when a member mentions it. A space has one agent: appointing is refused while another's appointment is in force, and for a caller that names an agent. Answers the space agent and its delegation." + inPersonSentence,
    input: {
      type: "object", required: ["conversation"], additionalProperties: false,
      properties: {
        conversation, agent: { ...id, description: "The id from offers.space or offers.organization. Omit for your own agent." },
        duration: { enum: ["P1D", "P7D", "P30D", "P90D", "until_revoked"], description: "How long it lasts: 90 days when left out, until revoked only where the organization allows it." },
        ...assistantIdentity, duties, sources, tone, skill: skillInput, instructions: instructionsInput, contacts, rules, welcome, relatedSpaces, admitGroups, actRules,
      },
    },
    output: answer,
  },
  get: {
    ...all, id: "chat.agent.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "chat.conversation", target: "conversation" }],
    description: "Answers the agent appointed to a Chat space you are a member of: which agent and whose, its mode, its duties, its sources and who appointed it. A source's name is given only where you may open it, a restricted entry otherwise; how many members cannot open a source is told to managers alone. Answers nothing under agent when the space has none. A manager who may appoint is also told, under offers, which agents the space can be given.",
    input: { type: "object", required: ["conversation"], additionalProperties: false, properties: { conversation } },
    output: { type: "object", properties: { agent: spaceAgentViewSchema, offers: spaceAgentOffersSchema, availableSkills: { type: "array", items: roleSkillSummarySchema } } },
  },
  update: {
    ...all, ...inPerson, id: "chat.agent.update", kind: "command", effect: "write", idempotent: true, acts: manages,
    description: "Changes a dedicated assistant's name or face, a space agent's duties, sources, tone, managing skill, extra space instructions or renews its appointment, as a manager of the space. A source some members cannot open is kept and not used in public. Refused for a caller that names an agent. Name the revision read; a changed appointment is a conflict. Answers the space agent." + inPersonSentence,
    input: {
      type: "object", required: ["conversation", "revision"], additionalProperties: false,
      properties: { conversation, revision, ...assistantIdentity, duties, sources, tone, skill: skillInput, instructions: instructionsInput, contacts, rules, welcome, relatedSpaces, admitGroups, actRules, duration: { enum: ["P1D", "P7D", "P30D", "P90D", "until_revoked"], description: "Renews the appointment for this long from now." } },
    },
    output: answer,
  },
  mode: {
    ...all, ...inPerson, id: "chat.agent.mode.set", kind: "command", effect: "write", idempotent: true, acts: manages,
    description: "Turns managed mode on or off for a space's agent, as a manager of the space, and posts a notice in the space. Turned off, what the agent was doing unprompted is cancelled within five seconds and it acts only when mentioned. Refused where the organization forbids managed mode, and for a caller that names an agent. Answers the space agent." + inPersonSentence,
    input: { type: "object", required: ["conversation", "mode"], additionalProperties: false, properties: { conversation, mode: { enum: [...spaceAgentModes] } } },
    output: answer,
  },
  stop: {
    ...all, ...inPerson, id: "chat.agent.stop", kind: "command", effect: "write", idempotent: true, acts: [...manages, { act: "disable", resource: "copilot.agent" }],
    description: "Ends an agent's appointment to a Chat space, as its appointer, any manager of the space or an administrator: within five seconds nothing more is posted, what waited is dropped, and the other managers are told. Its earlier messages stay. Answers the ended delegation." + inPersonSentence,
    input: { type: "object", required: ["conversation"], additionalProperties: false, properties: { conversation } },
    output: { type: "object", required: ["delegation"], properties: { delegation: agentDelegationSchema } },
  },
} satisfies Record<string, CapabilityDefinition>;

const event = (type: string, description: string, properties: Record<string, unknown>): EventDefinition => ({
  type, version: 1, description, resource: "chat.conversation",
  data: { type: "object", required: ["conversation"], properties: { conversation: { type: "string", description: "The space's conversation id." }, ...properties } },
});
const agent = { type: "string", description: "The agent's account id: an agent account's or a service account's." } as const;
const by = { type: "string", description: "Who did it, by user id." } as const;

export const spaceAgentEvents: EventDefinition[] = [
  event("chat.agent.appointed", "A manager appointed an agent to a Chat space.", { agent, by, delegation: { type: "string", description: "The appointment's id." } }),
  event("chat.agent.updated", "A space agent's duties, sources or tone changed, or its appointment was renewed.", { agent, by, revision: { type: "integer", description: "The appointment's revision now." } }),
  event("chat.agent.mode.changed", "Managed mode was turned on or off for a space's agent; the space is told by a notice.", { agent, by, mode: { type: "string", enum: [...spaceAgentModes] } }),
  event("chat.agent.stopped", "An agent's appointment to a Chat space ended: it no longer acts there.", {
    agent, by, reason: { type: "string", enum: ["stopped", "expired", "place_ended", "appointer_left", "agent_paused", "removed", "replaced"], description: "Why the appointment ended." },
  }),
  event("chat.agent.limited", "A space's managing agent reached its unprompted message flood limit or budget cap and paused autonomous replies (AGH-031, AGH-032).", {
    agent, reason: { type: "string", enum: ["hour", "day", "budget"], description: "Which limit stopped unprompted acting." },
  }),
];
