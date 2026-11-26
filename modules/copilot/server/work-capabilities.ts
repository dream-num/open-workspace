import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";
import { activityOutcomes, failureKinds, proposalStates, sourceKinds, workStates, type ProposalState } from "@open-workspace/copilot-contracts";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Work } from "./work.ts";
import type { Agents } from "./workspace-agent.ts";

/*
 * The agent's work on its own as capabilities (WA2; WSA-040): its person reads where it stands, wakes it or hands it a
 * task, stops and resumes it; lists, accepts and declines its proposals; reads its activity and undoes an act. The
 * page and programs use the same implementation, over HTTP, MCP, the command line and flows. Each change is an event
 * about the agent (`copilot.agent`), which the live channel brings only to its person.
 */

export const AGENT_RESOURCE = "copilot.agent";
const base = { version: 1, module: "copilot", execution: "inline", openWorld: false } as const;
const all = ["http", "mcp", "cli", "automation"] as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, channels: all, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", channels: all, requires: { scopes: ["write"] } } as const;
const personOnly = "Answering the agent's proposals, undoing its acts and letting it work again are its person's own decisions, made by them or an assistant they use, not a step of a flow that runs later.";

const effect = { type: "string", enum: ["none", "write", "external", "destructive"] };
const ref = { type: "object", required: ["workspace", "type", "id"], properties: { workspace: { type: "string" }, type: { type: "string" }, id: { type: "string" } } } as const;
const ruled = { type: "object", required: ["key", "level"], properties: { key: { type: "string" }, level: { type: "string" } }, description: "The agent's rule that asked first or refused, with the level that set it." };
const source: JsonSchema = {
  type: "object", required: ["kind"], description: "What started it: its schedule, an event (by its type and id), its person, a conversation or a routine.",
  properties: { kind: { type: "string", enum: [...sourceKinds] }, name: { type: "string" }, id: { type: "string" }, resource: ref },
};
const proposal: JsonSchema = {
  type: "object", required: ["id", "agent", "state", "capability", "input", "title", "effect", "to", "why", "source", "createdAt", "expiresAt"],
  properties: {
    id: { type: "string" }, agent: { type: "string" }, state: { type: "string", enum: [...proposalStates] },
    capability: { type: "string", description: "What the agent wants to call." }, input: { type: "object", description: "With what input." }, title: { type: "string" }, effect,
    to: { type: "array", items: { type: "string" }, description: "Whom it reaches, as the input names them." }, why: { type: "string" }, rule: ruled, source,
    run: { type: "string", description: "The agent's run that proposed it." }, createdAt: { type: "number" }, expiresAt: { type: "number", description: "When it lapses unanswered." },
    answeredAt: { type: "number" }, answeredBy: { type: "string", description: "The person who answered; never their agent." },
    reason: { type: "string", description: "Why it lapsed or failed." }, activity: { type: "string", description: "The activity its acceptance made." },
  },
};
const activity: JsonSchema = {
  type: "object", required: ["id", "agent", "at", "capability", "title", "effect", "outcome", "source", "undo"],
  properties: {
    id: { type: "string" }, agent: { type: "string" }, at: { type: "number" }, capability: { type: "string" }, title: { type: "string" }, effect,
    outcome: { type: "string", enum: [...activityOutcomes], description: "done; refused by a rule; proposed to its person; failed." },
    source, run: { type: "string" }, proposal: { type: "string" }, rule: ruled, reason: { type: "string" },
    resource: { ...ref, description: "What it made or changed." },
    undo: { type: "object", required: ["available"], properties: { available: { type: "boolean" }, reason: { type: "string" } }, description: "Whether it can be undone in one step, and why not." },
    undoneAt: { type: "number" }, undoneBy: { type: "string" },
  },
};
const failure: JsonSchema = {
  type: "object", required: ["id", "kind", "code", "message", "paused", "count", "firstAt", "lastAt"],
  properties: {
    id: { type: "string" }, kind: { type: "string", enum: [...failureKinds] }, code: { type: "string", description: "The error code programs read." }, message: { type: "string" },
    subject: { type: "string", description: "What it could not reach, by name." },
    action: { type: "object", required: ["kind"], properties: { kind: { type: "string", enum: ["requestAccess", "tellAdministrator", "openSettings", "retry"] }, resource: ref }, description: "What the person can do about it." },
    routine: { type: "string" }, paused: { type: "boolean", description: "The routine is paused until the cause is gone." },
    count: { type: "integer", description: "How many times it failed for this cause." }, firstAt: { type: "number" }, lastAt: { type: "number" },
  },
};
const status: JsonSchema = {
  type: "object", required: ["agent", "proactive", "state", "reason", "current", "budget", "hours", "waiting", "failures", "outputs"],
  properties: {
    agent: { type: "object", required: ["id", "name", "label"], properties: { id: { type: "string" }, name: { type: "string" }, label: { type: "string" } } },
    proactive: { type: "object", required: ["on", "level"], properties: { on: { type: "boolean" }, level: { type: "string", description: "Which level set proactive mode." }, locked: { type: "boolean" } } },
    state: { type: "string", enum: [...workStates] }, reason: { type: "string" },
    current: { type: "array", items: { type: "object", required: ["run", "prompt", "startedAt", "state"], properties: { run: { type: "string" }, prompt: { type: "string" }, startedAt: { type: "number" }, state: { type: "string", enum: ["running", "waiting"] } } } },
    nextWake: { type: "number" }, lastWake: { type: "number" }, stoppedAt: { type: "number" },
    budget: { type: "object", required: ["day", "used", "limit"], properties: { day: { type: "string" }, used: { type: "integer" }, limit: { type: "integer" } }, description: "Today's model calls against the daily budget." },
    hours: {
      type: "object", required: ["timeZone", "workingDays", "hours", "source", "working"], description: "The working hours the agent keeps, from the person's calendar or the defaults.",
      properties: { timeZone: { type: "string" }, workingDays: { type: "array", items: { type: "integer" } }, hours: { type: "array", items: { type: "object", properties: { start: { type: "string" }, end: { type: "string" } } } }, source: { type: "string", enum: ["calendar", "default"] }, working: { type: "boolean" } },
    },
    waiting: { type: "integer", description: "Proposals waiting for the person." }, failures: { type: "array", items: failure }, outputs: { type: "array", items: activity },
  },
};
const id = { type: "string", minLength: 1, maxLength: 100 };

const agentData = (properties: Record<string, JsonSchema>, required: string[]) => ({ type: "object" as const, required: ["agent", ...required], properties: { agent: { type: "string", description: "The agent's account." }, ...properties } });
export const workEvents: EventDefinition[] = [
  {
    type: "copilot.agent.acted", version: 1, resource: AGENT_RESOURCE,
    description: "A person's agent did something on its own, or tried to: done, refused by a rule, proposed to its person, or failed. Read it with copilot.activity.list.",
    data: agentData({ activity: { type: "string" }, capability: { type: "string" }, outcome: { type: "string", enum: [...activityOutcomes] }, source: { type: "string", enum: [...sourceKinds] }, resource: ref }, ["activity", "capability", "outcome", "source"]),
  },
  {
    type: "copilot.proposal.created", version: 1, resource: AGENT_RESOURCE,
    description: "A person's agent proposed something its rules do not let it do directly: it waits for its person's yes. Read it with copilot.proposal.list.",
    data: agentData({ proposal: { type: "string" }, capability: { type: "string" }, effect, to: { type: "array", items: { type: "string" } } }, ["proposal", "capability", "effect", "to"]),
  },
  {
    type: "copilot.proposal.answered", version: 1, resource: AGENT_RESOURCE,
    description: "A proposal of an agent was accepted or declined by its person, or lapsed, or failed when it was accepted.",
    data: agentData({ proposal: { type: "string" }, state: { type: "string", enum: proposalStates.filter((state) => state !== "waiting") }, by: { type: "string", description: "The person who answered." } }, ["proposal", "state"]),
  },
  {
    type: "copilot.activity.undone", version: 1, resource: AGENT_RESOURCE,
    description: "A person undid something their agent did on its own, from its activity list.",
    data: agentData({ activity: { type: "string" }, capability: { type: "string" } }, ["activity", "capability"]),
  },
  {
    type: "copilot.agent.stopped", version: 1, resource: AGENT_RESOURCE,
    description: "A person's agent was stopped, by its person or an administrator: its runs ended and it does nothing on its own until it is resumed.",
    data: agentData({ person: { type: "string" }, by: { type: "string" } }, ["person", "by"]),
  },
  {
    type: "copilot.agent.resumed", version: 1, resource: AGENT_RESOURCE,
    description: "A stopped agent was let work on its own again, from its next wake.",
    data: agentData({ person: { type: "string" }, by: { type: "string" } }, ["person", "by"]),
  },
  {
    type: "copilot.agent.failed", version: 1, resource: AGENT_RESOURCE,
    description: "An agent's work failed for a new cause, said once and not once per wake, or a routine that kept failing was paused. Read it with copilot.agent.status.",
    data: agentData({ failure: { type: "string" }, kind: { type: "string", enum: [...failureKinds] }, code: { type: "string" }, routine: { type: "string" }, paused: { type: "boolean" } }, ["failure", "kind", "code"]),
  },
];

export function workCapabilities(work: Work, agents: Agents): Capability[] {
  const define = <Input>(definition: CapabilityDefinition, run: Capability<Input>["run"], resources?: Capability<Input>["resources"]) => ({ definition, run, resources }) as Capability;
  return [
    define({
      ...query, id: "copilot.agent.status", acts: [{ act: "read", resource: "copilot.agent" }],
      description: "Reads where the caller's Workspace Agent stands in its work on its own (the Agent page): whether proactive mode is on and who set it; its state (working, idle, outside working hours, out of budget, stopped, off, not configured, suspended) with the reason; what it is doing now; when it looks next and last looked; today's model calls against its daily budget; the working hours it keeps; how many proposals wait; what failed, with what to do; and what it made.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: status,
    }, (_input, call) => work.status(call), (_input, call) => agents.delegatedResource(call, "read")),

    define<{ task?: string }>({
      ...command, id: "copilot.agent.wake", idempotent: false,
      acts: [{ act: "run_once", resource: "copilot.agent", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
      description: "Wakes the caller's Workspace Agent now, outside its schedule: it reads what changed since it last looked, and with a task, works on it in the background as the person's agent, within its rules and its daily budget. Proposals and acts it makes appear in copilot.proposal.list and copilot.activity.list. Answers with the agent's status.",
      input: { type: "object", additionalProperties: false, properties: { task: { type: "string", minLength: 1, maxLength: 4000, description: "Work to hand the agent, in words: \"prepare a brief for the Acme meeting\"." } } },
      output: status,
    }, (input, call) => work.wakeNow(call, input.task)),

    define<{ person?: string; all?: boolean }>({
      ...command, id: "copilot.agent.stop", idempotent: true,
      acts: [{ act: "disable", resource: "copilot.agent" }],
      description: "Stops a Workspace Agent's work at once: every run it has going ends, conversations included, what it had queued is cancelled, and it sends nothing more; it does nothing on its own until it is resumed, and still answers when its person asks in Copilot. A person stops their own; an administrator names a person, or all to stop every agent of the organization. Answers with the agents stopped.",
      input: {
        type: "object", additionalProperties: false,
        properties: { person: { type: "string", description: "For an administrator: whose agent. Left out: the caller's own." }, all: { type: "boolean", description: "For an administrator: every agent of the organization." } },
      },
      output: { type: "object", required: ["stopped", "at"], properties: { stopped: { type: "array", items: { type: "string" }, description: "The agents' accounts." }, at: { type: "number" } } },
    }, (input, call) => work.stop(call, input), (input, call) => agents.delegatedResource(call, "edit", input)),

    define<{ person?: string }>({
      ...command, id: "copilot.agent.resume", idempotent: true, channels: ["http", "mcp", "cli"], leftOut: { automation: personOnly },
      acts: [{ act: "resume", resource: "copilot.agent" }],
      description: "Lets a stopped Workspace Agent work on its own again, from its next wake within working hours. A person resumes their own; an administrator may name a person. Answers with the agent resumed.",
      input: { type: "object", additionalProperties: false, properties: { person: { type: "string", description: "For an administrator: whose agent. Left out: the caller's own." } } },
      output: { type: "object", required: ["resumed", "at"], properties: { resumed: { type: "string" }, at: { type: "number" } } },
    }, (input, call) => work.resume(call, input), (input, call) => agents.delegatedResource(call, "edit", input)),

    define<{ state?: ProposalState; limit?: number }>({
      ...query, id: "copilot.proposal.list", acts: [{ act: "read", resource: "copilot.proposal" }],
      description: "Lists the proposals of the caller's Workspace Agent, the latest first: what it wants to do and may not do directly, to whom, why and from which source, and whether each waits, was accepted, declined, lapsed or failed. One past its time lapses as it is listed.",
      input: { type: "object", additionalProperties: false, properties: { state: { type: "string", enum: [...proposalStates] }, limit: { type: "integer", minimum: 1, maximum: 200 } } },
      output: { type: "array", items: proposal },
    }, (input, call) => work.proposals(call, input)),

    define<{ id: string; input?: Record<string, unknown> }>({
      ...command, id: "copilot.proposal.accept", idempotent: false, channels: ["http", "mcp", "cli"], leftOut: { automation: personOnly },
      acts: [{ act: "approve", resource: "copilot.proposal" }],
      description: "Accepts a proposal of the caller's agent, as it was or with a changed input: the agent does it now, as the person's agent, checked again against its rules and the person's access, and the acceptance is recorded as the person's. A proposal no longer true, or past its time, lapses instead. Answers with the proposal and what the act answered.",
      input: { type: "object", additionalProperties: false, required: ["id"], properties: { id, input: { type: "object", description: "The input changed before accepting; left out, the proposal's own." } } },
      output: { type: "object", required: ["proposal", "output"], properties: { proposal, output: { description: "What the act answered." } } },
    }, (input, call) => work.accept(call, input.id, input.input)),

    define<{ id: string }>({
      ...command, id: "copilot.proposal.decline", idempotent: false, channels: ["http", "mcp", "cli"], leftOut: { automation: personOnly },
      acts: [{ act: "decline", resource: "copilot.proposal" }],
      description: "Declines a proposal of the caller's agent: nothing is done, and it stays in the list as declined. Answers with the proposal.",
      input: { type: "object", additionalProperties: false, required: ["id"], properties: { id } },
      output: proposal,
    }, (input, call) => work.decline(call, input.id)),

    define<{ before?: number; limit?: number }>({
      ...query, id: "copilot.activity.list", acts: [{ act: "read", resource: "copilot.activity" }],
      description: "Lists what the caller's Workspace Agent did on its own, the latest first: what, when, why (its schedule, an event, its person, an accepted proposal), what it made with a link, calls its rules refused with the rule and the level, and whether each can be undone in one step. Page with before, the time of the last entry shown.",
      input: { type: "object", additionalProperties: false, properties: { before: { type: "number" }, limit: { type: "integer", minimum: 1, maximum: 200 } } },
      output: { type: "array", items: activity },
    }, (input, call) => work.activities(call, input)),

    define<{ id: string }>({
      ...command, id: "copilot.activity.undo", idempotent: false, effect: "destructive", channels: ["http", "mcp", "cli"], leftOut: { automation: personOnly },
      acts: [{ act: "undo", resource: "copilot.activity" }],
      description: "Undoes one act of the caller's agent from its activity list in one step: a calendar block or a to-do it made is deleted, a document or folder it made goes to the trash, a file it trashed is restored. The undoing is the person's own act, run with their access. Answers with the activity entry, marked undone.",
      input: { type: "object", additionalProperties: false, required: ["id"], properties: { id } },
      output: activity,
    }, (input, call) => work.undo(call, input.id)),
  ];
}
