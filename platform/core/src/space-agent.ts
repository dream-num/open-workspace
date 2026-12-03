import { agentDelegationSchema } from "./agent-delegation.ts";
import { agentFaceSchema, type AgentFace } from "./agent-face.ts";
import type { CapabilityAct, CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * The space agent (CA1; docs/design/agent-host.md, section 10): an organization's agent appointed to one Chat space
 * by a manager of the space. Its appointment is an agent delegation of the place `chat.conversation`, kept by Chat.
 * It is written here because Chat keeps it, Copilot runs the agent, Admin offers the agents and sets the limits, and
 * none of them imports another. Nothing here is registered by a module yet.
 *
 * - `mentioned`, the default: the agent answers when a member mentions it, in that thread.
 * - `managed`: it also answers by itself where one of its duties applies (the owner, 2026-12-04). A manager turns it
 *   on per space; an organization may forbid it.
 * - In either mode it uses only what every member of the space may read (audience.ts). A mode never widens sources.
 */

export const spaceAgentModes = ["mentioned", "managed"] as const;
export type SpaceAgentMode = (typeof spaceAgentModes)[number];

/** What a managed agent does by itself. `answer`: questions asked in the space that nobody answered. A later package adds its own by name. */
export const spaceAgentDuties = ["answer"] as const;
export type SpaceAgentDuty = (typeof spaceAgentDuties)[number];

export interface SpaceAgentView {
  conversation: string;
  /** The organization's agent, by its service account. */
  agent: { id: string; name: string; face?: AgentFace };
  mode: SpaceAgentMode;
  /** The duties a manager turned on; none is done in the mode `mentioned`. */
  duties: SpaceAgentDuty[];
  appointedBy: string;
  appointedAt: number;
  /** Raised by every change. */
  revision: number;
}

/**
 * What keeps a managed agent from flooding a space. Each is a setting administrators change (`chat.managedQuietSeconds`,
 * `chat.managedAnswersPerHour`, `chat.managedConcurrent`); none has a published default, so they are ours.
 */
export const MANAGED_DEFAULTS = {
  /** How long a thread is left to people before the agent looks at it, in seconds. */
  quietSeconds: 20,
  /** The most answers the agent gives by itself in one space in an hour. */
  answersPerHour: 6,
  /** How many of its runs go at once in one space. */
  concurrent: 1,
} as const;

/** What the rules know of a message before any model is asked. */
export interface ManagedMessage {
  author: "person" | "agent" | "app";
  /** An edit of an earlier message, or a notice the workspace wrote. */
  edited?: boolean;
  notice?: boolean;
  encrypted?: boolean;
  /** A person answered in the thread since, within the quiet time. */
  answered?: boolean;
  /** The message mentions the agent, which the mentioned mode answers already. */
  mentionsAgent?: boolean;
}
export const managedSkips = ["mode", "author", "edited", "notice", "encrypted", "answered", "mentioned", "rate"] as const;
export type ManagedSkip = (typeof managedSkips)[number];

/**
 * Why a message wakes no run of a managed agent, by the rules alone, or `undefined` when the fast model is asked next:
 * rules come before any model (decision 0033). `given` are the times of the answers it gave by itself in this space.
 */
export function managedSkip(agent: Pick<SpaceAgentView, "mode" | "duties">, message: ManagedMessage, given: readonly number[], now: number,
  limits: { answersPerHour: number } = MANAGED_DEFAULTS): ManagedSkip | undefined {
  if (agent.mode !== "managed" || !agent.duties.length) return "mode";
  if (message.author !== "person") return "author";
  if (message.encrypted) return "encrypted";
  if (message.notice) return "notice";
  if (message.edited) return "edited";
  if (message.mentionsAgent) return "mentioned";
  if (message.answered) return "answered";
  if (given.filter((at) => at > now - 3_600_000 && at <= now).length >= limits.answersPerHour) return "rate";
  return undefined;
}

const id = { type: "string", minLength: 1, maxLength: 200 } as const;
const conversation = { ...id, description: "The space's conversation id, from chat.conversation.list." } as const;

export const spaceAgentViewSchema = {
  type: "object", required: ["conversation", "agent", "mode", "duties", "appointedBy", "appointedAt", "revision"], additionalProperties: false,
  properties: {
    conversation,
    agent: { type: "object", required: ["id", "name"], additionalProperties: false, properties: { id, name: id, face: agentFaceSchema } },
    mode: { enum: [...spaceAgentModes], description: "mentioned: it answers when mentioned. managed: it also answers by itself where a duty applies." },
    duties: { type: "array", uniqueItems: true, items: { enum: [...spaceAgentDuties] }, description: "What it does by itself in managed mode." },
    appointedBy: { ...id, description: "The manager who appointed it, by user id." },
    appointedAt: { type: "integer", minimum: 0 }, revision: { type: "integer", minimum: 1 },
  },
} as const satisfies JsonSchema;

const all = { channels: ["http", "mcp", "cli", "automation"], openWorld: false, module: "chat", version: 1, execution: "inline", requires: { scopes: ["write"] } } as const;
const manages: CapabilityAct[] = [{ act: "manage_access", resource: "chat.conversation", target: "conversation", reaches: ["people"] }];
const answer = { type: "object", required: ["agent"], properties: { agent: spaceAgentViewSchema, delegation: agentDelegationSchema } } as const;
const revision = { type: "integer", minimum: 1, description: "The appointment's revision as read with chat.agent.get." } as const;

export const spaceAgentCapabilities = {
  appoint: {
    ...all, id: "chat.agent.appoint", kind: "command", effect: "write", idempotent: true, acts: [...manages, { act: "enable", resource: "copilot.agent" }],
    description: "Appoints one of the organization's agents to a Chat space, as a manager of the space, in the mode mentioned: it answers when a member mentions it, from what every member may read. A space has one agent; appointing another replaces it. Answers the space agent and its delegation.",
    input: {
      type: "object", required: ["conversation", "agent"], additionalProperties: false,
      properties: { conversation, agent: { ...id, description: "The organization's agent, by its service account id, among those offered to spaces." } },
    },
    output: answer,
  },
  get: {
    ...all, id: "chat.agent.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "chat.conversation", target: "conversation" }],
    description: "Answers the agent appointed to a Chat space you are a member of: which agent, its mode, the duties turned on and who appointed it. Answers nothing under agent when the space has none.",
    input: { type: "object", required: ["conversation"], additionalProperties: false, properties: { conversation } },
    output: { type: "object", properties: { agent: spaceAgentViewSchema } },
  },
  change: {
    ...all, id: "chat.agent.change", kind: "command", effect: "write", idempotent: true, acts: manages,
    description: "Changes a space agent's mode or duties, as a manager of the space: managed lets it answer by itself where a duty applies, mentioned only when it is mentioned. Refused where the organization forbids managed mode. Name the revision read. Answers the space agent.",
    input: {
      type: "object", required: ["conversation", "revision"], additionalProperties: false,
      properties: {
        conversation, revision, mode: { enum: [...spaceAgentModes] },
        duties: { type: "array", uniqueItems: true, items: { enum: [...spaceAgentDuties] }, description: "The duties turned on; the others are off." },
      },
    },
    output: answer,
  },
  stop: {
    ...all, id: "chat.agent.stop", kind: "command", effect: "write", idempotent: true, acts: manages,
    description: "Stops a managed space agent at once, as a manager of the space or an administrator: what it is answering now and what waits is cancelled, and its mode becomes mentioned. It stays appointed. Answers the space agent and how many runs were cancelled.",
    input: { type: "object", required: ["conversation"], additionalProperties: false, properties: { conversation } },
    output: { type: "object", required: ["agent", "cancelled"], properties: { agent: spaceAgentViewSchema, cancelled: { type: "integer", minimum: 0 } } },
  },
  dismiss: {
    ...all, id: "chat.agent.dismiss", kind: "command", effect: "write", idempotent: true, acts: [...manages, { act: "disable", resource: "copilot.agent" }],
    description: "Ends an agent's appointment to a Chat space, as a manager of the space: it no longer answers there, mentioned or not, and what it was answering is cancelled. Its earlier messages stay. Answers whether the space had an agent.",
    input: { type: "object", required: ["conversation"], additionalProperties: false, properties: { conversation } },
    output: { type: "object", required: ["dismissed"], properties: { dismissed: { type: "boolean" } } },
  },
} satisfies Record<string, CapabilityDefinition>;

const event = (type: string, description: string, properties: Record<string, unknown>): EventDefinition => ({
  type, version: 1, description, resource: "chat.conversation",
  data: { type: "object", required: ["conversation"], properties: { conversation: { type: "string", description: "The space's conversation id." }, ...properties } },
});
const agent = { type: "string", description: "The agent's service account id." } as const;
const by = { type: "string", description: "Who did it, by user id." } as const;

export const spaceAgentEvents: EventDefinition[] = [
  event("chat.agent.appointed", "A manager appointed one of the organization's agents to a Chat space.", { agent, by }),
  event("chat.agent.changed", "A space agent's mode or duties changed, or it was stopped and set back to answering only when mentioned.", {
    agent, by, mode: { type: "string", enum: [...spaceAgentModes] }, stopped: { type: "boolean", description: "Whether the change was a stop, which also cancelled its runs." },
    revision: { type: "integer", description: "The appointment's revision now." },
  }),
  event("chat.agent.dismissed", "An agent's appointment to a Chat space ended: it no longer answers there.", {
    agent, by, reason: { type: "string", enum: ["stopped", "expired", "place_ended", "appointer_left", "agent_paused", "removed", "replaced"], description: "Why the appointment ended." },
  }),
];
