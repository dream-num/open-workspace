import { agentFaceSchema, type AgentFace, type AgentOwnerBadge } from "./agent-face.ts";
import type { JsonSchema } from "./capability.ts";
import { errorCodes, resolutions, type ErrorCode, type Resolution } from "./errors.ts";
import { grantItemSchema, type GrantItem } from "./grant.ts";
import { resourceRefSchema, type ResourceRef } from "./resource.ts";
import { activitySkillRefSchema, type ActivitySkillRef } from "./skills.ts";
import { taskStates, type TaskState } from "./task.ts";

/** A person's selected name or face changed in the workspace that published the event. */
export const agentProfileChanged = "copilot.agent.changed";

/*
 * "My agents" (AP4; AGP-003, AGP-040 to AGP-044; decision 0069, item 7): what each of a person's agents may do, and
 * what each did, by task. The identity module serves it; the audit record and the tasks are what it is made from, so
 * a person's activity and the administrators' audit name the same task, the same operation and the same grant.
 *
 * Three ids are shared by both (AGP-044):
 *
 *  - the task: the piece of work a call belongs to (`activityTaskOf`);
 *  - the operation: one act. A retry of the same act carries the same operation, a second act another;
 *  - the grant: the person's grant to the app, with the items of it the call was allowed by.
 *
 * "It was sent twice" is then told apart: two tasks are two task ids; one retry is one operation recorded more than
 * once (`attempts`); one act shown twice is one record id.
 */

/**
 * The task a recorded call belongs to: the task of a mention when the credential was made for one, else the chain of
 * work it is part of (a run of the inside agent, a flow's run, a queued task and the call that asked for it), else the
 * request alone. The pipeline writes it on every record, and names a lone call its caller keyed by its operation, so
 * that a retry of it is the same task; this derives it for a record a module wrote itself, which names none.
 */
export function activityTaskOf(record: { requestId: string; correlationId?: string; delegation?: { task?: string } }): string {
  return record.delegation?.task ?? record.correlationId ?? record.requestId;
}

/** A person's own Workspace Agent, an outside agent or app they connected, or an organization's service account. */
export const agentKinds = ["inside", "app", "service"] as const;
export type AgentKind = (typeof agentKinds)[number];

export interface AgentRef { kind: AgentKind; id: string; name: string }

/** A rule of decision 0042 in effect for an agent, with the level that set it and whether a level above locked it. */
export interface AgentRuleView {
  key: string;
  /** What the rule governs, in words. */
  label: string;
  value: string | boolean;
  /** `deployment`, `organization`, `group`, `person` or `default`. */
  level: string;
  /** Present when a level above the person fixed it: the person cannot change it. */
  locked?: { level: string; reason?: string };
}

/** One item of a grant, as its person reads it: with the resource's name where they may see it now, and who granted it. */
export interface AgentItemView extends GrantItem {
  resourceName?: string;
  grantedByName?: string;
}

export const agentStates = ["active", "paused", "suspended"] as const;
export type AgentState = (typeof agentStates)[number];

/** One of a person's agents in one organization, with what it may do there. */
export interface AgentView extends AgentRef {
  /** The caller's own profile in this account's organization, when its module keeps one. */
  face?: AgentFace;
  /** Who this agent belongs to, for composite agent avatars (AGV0, AGV1). */
  owner?: AgentOwnerBadge;
  workspace: string;
  workspaceName?: string;
  /** The app's home page, when it gave one. */
  uri?: string;
  /** For an app: its grant, the coarse scopes of its tokens, and when it was given and last used. */
  grant?: string;
  scopes?: string[];
  /** A sign-in app only learns who the person is: it calls nothing in the workspace. */
  signIn?: boolean;
  grantedAt?: number;
  usedAt?: number;
  /** For a terminal its person trusts (a device sign-in): until when "ask first" is the person's own asking. */
  trustedUntil?: number;
  /** `paused` by its person; `suspended` while its person is not an active member. */
  state: AgentState;
  pausedAt?: number;
  /** Whether its person can pause it here: where an account of it is kept. Absent for an app, which is disconnected instead. */
  pausable?: boolean;
  /** What it may do, on which resources and toward whom. Empty for the inside agent, whose rules are its delegation (AGP-011). */
  items: AgentItemView[];
  /** For the inside agent, where its work on its own stands, when the module that runs it says. */
  work?: { state: string; reason: string };
}

/**
 * A person's agents in every organization of theirs, and the rules that bound each of them in the organization the
 * person works in now: decision 0042's rules are one set for the person, whichever agent or app acts for them.
 */
export interface AgentList {
  agents: AgentView[];
  rules: AgentRuleView[];
}

/** `waiting`: it waits for someone's answer. `decided`: the agent decided something without calling a capability. */
export const stepOutcomes = ["done", "failed", "refused", "waiting", "decided"] as const;
export type StepOutcome = (typeof stepOutcomes)[number];

/** Where a task came from: the inside agent's own ways, a mention, or the way in the call arrived by. */
export const activitySources = ["copilot", "schedule", "event", "routine", "flow", "mention", "mcp", "http", "cli", "automation", "page"] as const;
export type ActivitySourceKind = (typeof activitySources)[number];
export interface ActivitySource { kind: ActivitySourceKind; name?: string }

/** One act of a task: a capability called, on what, under which grant, and how it ended. */
export interface ActivityStep {
  /** The audit record that says how it ended, by the id Admin's audit shows: the attempt that did it, else the latest. For a note of the agent's module, the note's. */
  id: string;
  /** The operation, shared with the audit. */
  operation: string;
  at: number;
  capability?: string;
  /** The capability's first sentence, or what the agent's module said of it. */
  title: string;
  /** The acts it was, on which kinds of resource, as the capability declared them. */
  acts: { act: string; resource: string }[];
  /** Whom else it reaches, as the capability declares: people, systems outside the workspace. */
  reaches?: ("people" | "outside")[];
  outcome: StepOutcome;
  /** The code it was refused or failed with. */
  code?: ErrorCode;
  /** The way out the refusal named (AGP-034). */
  resolution?: Resolution;
  /** Why, in words, when the agent's module said. */
  reason?: string;
  /** The rule that asked first or refused, with the level that set it. */
  rule?: { key: string; level: string };
  /** It ran without asking although a rule says "ask first", because its person trusted the terminal it came from. */
  trusted?: boolean;
  /** The request or proposal it waits for; deciding it is done where requests are decided. */
  request?: string;
  /** What it acted on or made. `name` is present only where the reader may see the resource now. */
  resource?: ResourceRef & { name?: string };
  revision?: number;
  /** What the agent read to decide, when its module says. */
  sources?: ResourceRef[];
  recipients?: string[];
  /** The connection to an outside system it went through. */
  outside?: string;
  /** The grant it ran under, with the items that allowed it. Absent for the inside agent, whose rules allow it. */
  grant?: { id: string; items: string[] };
  channel: string;
  /** The queued task it ran in or started, and where that stands now. */
  queued?: { task: string; state?: TaskState };
  /** How many times the operation was recorded: more than one is a retry of the same act, not a second act. */
  attempts: number;
  /** Every audit record of the operation, oldest first. */
  records: string[];
  /** The hosting or managing skill the appointed agent used (AX4; AGH-020). */
  skill?: ActivitySkillRef;
  /** Offered only where the capability declares an undo; otherwise why not, and the act stands as `outcome` says. */
  undo: { available: boolean; capability?: string; reason?: string; undoneAt?: number };
}

export const activityStates = ["done", "failed", "refused", "waiting", "running"] as const;
export type ActivityState = (typeof activityStates)[number];

/** A task: what one agent did for one person, or for the organization, from one start. */
export interface ActivityTask {
  /** The task id, shared with the audit. */
  id: string;
  workspace: string;
  agent: AgentRef;
  /** Who it acted for and so who started it: the person, or the service account itself. */
  startedBy: { id: string; name: string; kind: string };
  for: "person" | "organization";
  from: ActivitySource;
  /** The meeting or Chat space an appointed agent acted in, when the task ran under an appointment (AGH-033). */
  place?: { type: "rtc.call" | "chat.conversation"; id: string; name?: string; delegation?: string; appointedBy?: { id: string; name: string } };
  /** What was asked, when the agent's module knows it. */
  title?: string;
  startedAt: number;
  endedAt: number;
  state: ActivityState;
  /** The hosting or managing skill the appointed agent used in this task (AX4; AGH-020). */
  skill?: ActivitySkillRef;
  steps: ActivityStep[];
}

const text = { type: "string" } as const;
const time = { type: "number" } as const;
export const agentRuleSchema: JsonSchema = {
  type: "object", required: ["key", "label", "value", "level"],
  properties: { key: text, label: text, value: { type: ["string", "boolean"] }, level: text,
    locked: { type: "object", required: ["level"], properties: { level: text, reason: text }, description: "A level above the person fixed the rule." } },
};
export const agentViewSchema: JsonSchema = {
  type: "object", required: ["kind", "id", "name", "workspace", "state", "items"],
  properties: {
    kind: { enum: [...agentKinds], description: "inside: the person's Workspace Agent; app: an outside agent or app they connected; service: a service account." },
    id: text, name: text, face: agentFaceSchema, workspace: text, workspaceName: text, uri: text, grant: text, scopes: { type: "array", items: text }, signIn: { type: "boolean" },
    grantedAt: time, usedAt: time, trustedUntil: { ...time, description: "Until when its person trusts this terminal: a rule that says ask first does not ask meanwhile." }, state: { enum: [...agentStates] }, pausedAt: time, pausable: { type: "boolean" },
    items: { type: "array", items: { ...grantItemSchema, additionalProperties: true, properties: { ...grantItemSchema.properties, resourceName: text, grantedByName: text } } },
    work: { type: "object", required: ["state", "reason"], properties: { state: text, reason: text } },
  },
};
export const agentListSchema: JsonSchema = {
  type: "object", required: ["agents", "rules"],
  properties: {
    agents: { type: "array", items: agentViewSchema },
    rules: { type: "array", items: agentRuleSchema, description: "The rules in effect for the caller's agents in the active organization, each with the level that set it and whether it is locked." },
  },
};
const named = { ...resourceRefSchema, additionalProperties: true };
export const activityStepSchema: JsonSchema = {
  type: "object", required: ["id", "operation", "at", "title", "acts", "outcome", "channel", "attempts", "records", "undo"],
  properties: {
    id: { ...text, description: "The audit record that says how it ended." }, operation: { ...text, description: "One act: a retry carries the same operation." },
    at: time, capability: text, title: text,
    acts: { type: "array", items: { type: "object", required: ["act", "resource"], properties: { act: text, resource: text } } },
    reaches: { type: "array", items: { enum: ["people", "outside"] } },
    outcome: { enum: [...stepOutcomes] }, code: { enum: [...errorCodes] }, resolution: { enum: [...resolutions] }, reason: text,
    rule: { type: "object", required: ["key", "level"], properties: { key: text, level: text } },
    trusted: { type: "boolean", description: "It ran without asking under a rule that says ask first, because its person trusted the terminal it came from." },
    request: { ...text, description: "The request or proposal it waits for." },
    resource: { ...named, description: "What it acted on or made; name is given only where the reader may see it now." }, revision: time,
    sources: { type: "array", items: named, description: "What the agent read to decide." },
    recipients: { type: "array", items: text }, outside: text,
    grant: { type: "object", required: ["id", "items"], properties: { id: text, items: { type: "array", items: text } } },
    channel: text,
    queued: { type: "object", required: ["task"], properties: { task: text, state: { enum: [...taskStates] } } },
    attempts: { type: "integer", minimum: 1, description: "More than one: the same act was retried." },
    records: { type: "array", items: text },
    skill: activitySkillRefSchema,
    undo: { type: "object", required: ["available"], properties: { available: { type: "boolean" }, capability: text, reason: text, undoneAt: time } },
  },
};
export const activityTaskSchema: JsonSchema = {
  type: "object", required: ["id", "workspace", "agent", "startedBy", "for", "from", "startedAt", "endedAt", "state", "steps"],
  properties: {
    id: { ...text, description: "The task, shared with the audit." }, workspace: text,
    agent: { type: "object", required: ["kind", "id", "name"], properties: { kind: { enum: [...agentKinds] }, id: text, name: text } },
    startedBy: { type: "object", required: ["id", "name", "kind"], properties: { id: text, name: text, kind: text } },
    for: { enum: ["person", "organization"] },
    from: { type: "object", required: ["kind"], properties: { kind: { enum: [...activitySources] }, name: text } },
    place: {
      type: "object", required: ["type", "id"],
      properties: {
        type: { enum: ["rtc.call", "chat.conversation"] }, id: text, name: text, delegation: text,
        appointedBy: { type: "object", required: ["id", "name"], properties: { id: text, name: text } },
      },
      description: "The meeting or Chat space an appointed agent acted in, with its delegation id and appointer (AGH-033).",
    },
    title: text, startedAt: time, endedAt: time, state: { enum: [...activityStates] },
    skill: activitySkillRefSchema,
    steps: { type: "array", items: activityStepSchema },
  },
};

/** How a step that ended otherwise than done is told: a refusal is somebody's or some rule's no, a failure is not. */
export function refused(code: ErrorCode): boolean {
  return code === "forbidden" || code === "unauthenticated" || code === "not_enabled";
}

/** Where a task stands, from its steps: what waits comes first, then what runs, then how the last of it ended. */
export function activityStateOf(steps: Pick<ActivityStep, "outcome" | "queued">[]): ActivityState {
  if (steps.some((step) => step.outcome === "waiting")) return "waiting";
  if (steps.some((step) => step.queued?.state && !["done", "failed", "cancelled"].includes(step.queued.state))) return "running";
  if (steps.some((step) => step.outcome === "failed" || step.queued?.state === "failed")) return "failed";
  if (steps.length && steps.every((step) => step.outcome === "refused")) return "refused";
  return "done";
}
