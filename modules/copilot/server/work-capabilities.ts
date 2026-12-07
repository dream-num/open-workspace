import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";
import { activityOutcomes, budgetPeriods, failureKinds, sourceKinds, workStates } from "@open-workspace/copilot-contracts";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { CallDecision, ConfigureCalling } from "./conversation.ts";
import { agentCallStates, conversationChanged, highlightFormats, highlightSources, type HighlightFormat, type HighlightPreferences } from "@open-workspace/copilot-contracts";
import { highlightIntervals } from "./chat-highlights.ts";
import type { Work } from "./work.ts";
import type { Agents } from "./workspace-agent.ts";

/*
 * The agent's work on its own as capabilities (WA2; WSA-040): its person reads where it stands, wakes it or hands it a
 * task, stops and resumes it. Its proposals are requests its person decides (workspace.request.list, .get, .decide;
 * AP3). What it did is read, and undone, in My agents
 * (identity.activity.list, identity.activity.undo), for this agent and every other of the person's. The
 * page and programs use the same implementation, over HTTP, MCP, the command line and flows. Each change is an event
 * about the agent (`copilot.agent`), which the live channel brings only to its person.
 */

export const AGENT_RESOURCE = "copilot.agent";
const base = { version: 1, module: "copilot", execution: "inline", openWorld: false } as const;
const all = ["http", "mcp", "cli", "automation"] as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, channels: all, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", channels: all, requires: { scopes: ["write"] } } as const;
const personOnly = "Letting the agent work again is its person's own decision, made by them or an assistant they use, not a step of a flow that runs later.";

const privateChannels = {
  channels: ["http", "cli"], leftOut: {
    mcp: "A private assistant conversation and permission to ring belong to the signed-in employee in person.",
    automation: "A flow cannot read someone's private conversation, authorize ringing or answer a call for them.",
  },
} as const;
const callingFields = { enabled: { type: "boolean" }, onProposal: { type: "boolean" }, at: { type: "integer", minimum: 1, description: "The employee's chosen upcoming callback instant in Unix milliseconds." }, calendarEvent: { type: "string", minLength: 1, maxLength: 200 } } as const;
const calling: JsonSchema = { type: "object", required: ["enabled", "onProposal", "version"], properties: { ...callingFields, version: { type: "integer" } } };
const invitation: JsonSchema = { type: "object", required: ["id", "session", "state", "createdAt", "expiresAt"], properties: {
  id: { type: "string" }, session: { type: "string" }, state: { enum: [...agentCallStates] }, createdAt: { type: "integer" }, expiresAt: { type: "integer" },
} };
const highlightSettings: JsonSchema & { type: "object" } = { type: "object", required: ["sources", "minutes", "version"], additionalProperties: false, properties: {
  sources: { type: "array", uniqueItems: true, items: { enum: [...highlightSources] } }, minutes: { type: "integer", enum: highlightIntervals }, version: { type: "integer", minimum: 0 },
} };
const notice: JsonSchema = { type: "object", required: ["id", "kind", "at", "title"], properties: {
  highlightRevision: { type: "string" }, highlightOutputs: { type: "array", items: { type: "object", required: ["id", "format"], properties: { id: { type: "string" }, format: { enum: [...highlightFormats] } } } },
  highlight: { type: "array", items: { type: "object", required: ["author", "excerpt", "route", "reason"], properties: {
    author: { type: "string" }, excerpt: { type: "string" }, route: { type: "string" }, reason: { enum: [...highlightSources] },
  } } },
  preparation: { type: "object", required: ["event", "recurrenceId", "start", "points"], properties: { event: { type: "string" }, recurrenceId: { type: "string" }, start: { type: "string" }, file: { type: "string" },
    points: { type: "array", items: { type: "object", required: ["text", "route"], properties: { text: { type: "string" }, route: { type: "string" } } } } } },
  todo: { type: "object", required: ["id", "title"], properties: { id: { type: "string" }, title: { type: "string" } } },
  id: { type: "string" }, kind: { enum: ["proposal", "work"] }, at: { type: "integer" }, title: { type: "string" },
  report: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } },
  followup: { type: "object", required: ["mailbox", "message", "item", "subject", "excerpt", "recipients"], properties: {
    mailbox: { type: "string" }, message: { type: "string" }, item: { type: "string" }, subject: { type: "string" }, excerpt: { type: "string" }, recipients: { type: "array", items: { type: "string" } }, reply: { type: "string" },
  } },
  minutes: { type: "object", required: ["recording", "points"], properties: { recording: { type: "string" }, points: { type: "array", items: { type: "string" } },
    todos: { type: "array", items: { type: "object", required: ["id", "title"], properties: { id: { type: "string" }, title: { type: "string" } } } } } },
  meetingRecap: { type: "object", required: ["summary", "call", "decisions", "actions", "link"], properties: {
    summary: { type: "string" }, call: { type: "string" }, meeting: { type: "string" }, title: { type: "string" },
    decisions: { type: "array", items: { type: "string" } },
    actions: { type: "array", items: { type: "object", required: ["title"], properties: {
      title: { type: "string" }, todo: { type: "string" }, dueDate: { type: "string" }, acceptedInMeeting: { type: "boolean" },
    } } },
    openQuestions: { type: "array", items: { type: "string" } },
    link: { type: "string" }, file: { type: "string" },
  } },
  attendeeNotes: { type: "object", required: ["id", "call", "agentName", "summary", "spokeUpdate", "itemCount"], properties: {
    id: { type: "string" }, call: { type: "string" }, meeting: { type: "string" }, meetingTitle: { type: "string" },
    agentName: { type: "string" }, summary: { type: "string" }, spokeUpdate: { type: "boolean" }, itemCount: { type: "integer" },
  } },
  request: { type: "string" },
} };

const effect = { type: "string", enum: ["none", "write", "external", "destructive"] };
const ref = { type: "object", required: ["workspace", "type", "id"], properties: { workspace: { type: "string" }, type: { type: "string" }, id: { type: "string" } } } as const;
const ruled = { type: "object", required: ["key", "level"], properties: { key: { type: "string" }, level: { type: "string" } }, description: "The agent's rule that asked first or refused, with the level that set it." };
const source: JsonSchema = {
  type: "object", required: ["kind"], description: "What started it: its schedule, an event (by its type and id), its person, a conversation or a routine.",
  properties: { kind: { type: "string", enum: [...sourceKinds] }, name: { type: "string" }, id: { type: "string" }, resource: ref },
};
const activity: JsonSchema = {
  type: "object", required: ["id", "agent", "at", "capability", "title", "effect", "outcome", "source"],
  properties: {
    id: { type: "string" }, agent: { type: "string" }, at: { type: "number" }, capability: { type: "string" }, title: { type: "string" }, effect,
    outcome: { type: "string", enum: [...activityOutcomes], description: "done; refused by a rule; proposed to its person; failed." },
    source, run: { type: "string" }, confirmation: { type: "string", description: "The request its person was asked to decide, for a proposal and the act its approval ran." }, rule: ruled, reason: { type: "string" },
    resource: { ...ref, description: "What it made or changed." },
  },
};
const budgetPeriod: JsonSchema = { type: "string", enum: [...budgetPeriods], description: "Budget period of a budget failure. A day follows the employee's time zone and a month follows UTC. Older daily failures omit it." };
const failure: JsonSchema = {
  type: "object", required: ["id", "kind", "code", "message", "paused", "count", "firstAt", "lastAt"],
  properties: {
    id: { type: "string" }, kind: { type: "string", enum: [...failureKinds] }, budgetPeriod, code: { type: "string", description: "The error code programs read." }, message: { type: "string" },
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
    wakeSchedule: { type: "string", description: "The effective recurring check interval (RFC 5545 FREQ and INTERVAL)." }, nextWake: { type: "number" }, lastWake: { type: "number" }, stoppedAt: { type: "number" },
    budget: { type: "object", required: ["day", "used", "limit"], properties: { day: { type: "string" }, used: { type: "integer" }, limit: { type: "integer" } }, description: "Today's model calls against the daily budget." },
    hours: {
      type: "object", required: ["timeZone", "workingDays", "hours", "source", "working"], description: "The working hours the agent keeps, from the person's calendar or the defaults.",
      properties: { timeZone: { type: "string" }, workingDays: { type: "array", items: { type: "integer" } }, hours: { type: "array", items: { type: "object", properties: { start: { type: "string" }, end: { type: "string" } } } }, source: { type: "string", enum: ["calendar", "default"] }, working: { type: "boolean" } },
    },
    waiting: { type: "integer", description: "Requests of the agent's waiting for the person's decision: its proposals and what its runs ask." }, failures: { type: "array", items: failure }, outputs: { type: "array", items: activity },
  },
};
const id = { type: "string", minLength: 1, maxLength: 100 };

const agentData = (properties: Record<string, JsonSchema>, required: string[]) => ({ type: "object" as const, required: ["agent", ...required], properties: { agent: { type: "string", description: "The agent's account." }, ...properties } });
export const workEvents: EventDefinition[] = [
  { type: conversationChanged, version: 1, resource: AGENT_RESOURCE, description: "The employee's private agent messages, call or calling preferences changed. The owner may reread copilot.agent.conversation.get.",
    data: { type: "object", required: ["agent"], additionalProperties: false, properties: { agent: { type: "string" } } } },
  {
    type: "copilot.agent.acted", version: 1, resource: AGENT_RESOURCE,
    description: "A person's agent did something on its own, or tried to: done, refused by a rule, proposed to its person, or failed. Read what it did with identity.activity.list.",
    data: agentData({ activity: { type: "string" }, capability: { type: "string" }, outcome: { type: "string", enum: [...activityOutcomes] }, source: { type: "string", enum: [...sourceKinds] }, resource: ref }, ["activity", "capability", "outcome", "source"]),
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
    data: agentData({ failure: { type: "string" }, kind: { type: "string", enum: [...failureKinds] }, budgetPeriod, code: { type: "string" }, routine: { type: "string" }, paused: { type: "boolean" } }, ["failure", "kind", "code"]),
  },
];

export function workCapabilities(work: Work, agents: Agents): Capability[] {
  const define = <Input>(
    definition: CapabilityDefinition,
    run: Capability<Input>["run"],
    resources?: Capability<Input>["resources"],
    extra?: Pick<Capability<Input>, "availability">,
  ) => ({ definition, run, resources, ...(extra ?? {}) }) as Capability;
  const nonGuestAvailability: Pick<Capability, "availability"> = {
    availability: (caller) =>
      caller.role === "guest"
        ? { state: "not_enabled", reason: "Guests do not have a personal Workspace Agent." }
        : { state: "ready" },
  };
  return [
    define<{ includeNotices?: boolean }>({ ...query, ...privateChannels, id: "copilot.agent.conversation.get", acts: [{ act: "read", resource: "copilot.agent" }],
      description: "Reads the signed-in employee's private agent conversation ID, recent proactive messages in chronological order, their calling preferences and the current invitation. Read or continue the same session with copilot.session.read and copilot.run.start.",
      input: { type: "object", additionalProperties: false, properties: { includeNotices: { type: "boolean", description: "False to read only the call state and preferences without loading message history." } } },
      output: { type: "object", required: ["session", "notices", "calling"], properties: { session: { type: "string" }, generation: { type: "integer" }, notices: { type: "array", items: notice }, highlightPreferences: highlightSettings, calling, invitation } },
    }, (input, call) => work.conversation.read(call, input.includeNotices)),
    define<HighlightPreferences>({ ...command, ...privateChannels, id: "copilot.agent.highlights.configure", idempotent: false,
      acts: [{ act: "edit", resource: "copilot.agent" }], description: "Choose which new Chat sources reach your private secretary and the interval for grouping them. An empty selection turns highlights off.",
      input: highlightSettings, output: highlightSettings,
    }, (input, call) => work.conversation.configureHighlights(call, input)),
    define<{ id: string; revision: string; format?: Exclude<HighlightFormat, "todo"> }>({ ...command, ...privateChannels, id: "copilot.agent.highlight.create", idempotent: true,
      acts: [{ act: "create", resource: "drive.file", when: "format" }, { act: "create", resource: "todos.todo", unless: "format" }],
      description: "Create the personal task, document, spreadsheet or presentation an employee selected from exactly the Chat messages they reviewed. Returns the editable result.",
      input: { type: "object", additionalProperties: false, required: ["id", "revision"], properties: { id: { type: "string" }, revision: { type: "string", pattern: "^[a-f0-9]{64}$" }, format: { enum: ["doc", "sheet", "slide"], description: "The editable file type. Omit format to create an item in your own Tasks list." } } },
      output: { type: "object", required: ["id", "format"], properties: { id: { type: "string" }, format: { enum: [...highlightFormats] } } },
    }, (input, call) => work.conversation.createHighlightOutput(call, input.id, input.revision, input.format ?? "todo")),
    { ...define<{ id: string; revision: string }>({ ...command, ...privateChannels, id: "copilot.agent.highlight.reply", idempotent: true, openWorld: true,
      acts: [{ act: "read", resource: "chat.conversation", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
      description: "Prepare an editable, unsent reply from the employee's selected private Chat highlight. Checks the reviewed messages again when returning a saved result.",
      input: { type: "object", additionalProperties: false, required: ["id", "revision"], properties: { id: { type: "string" }, revision: { type: "string", pattern: "^[a-f0-9]{64}$" } } },
      output: { type: "object", required: ["workspace", "user", "conversation", "text"], properties: { workspace: { type: "string" }, user: { type: "string" }, conversation: { type: "string" }, thread: { type: "string" }, text: { type: "string" } } },
    }, (input, call, signal) => work.conversation.highlightReply(call, input.id, input.revision, signal)),
      authorizeResult: (input, call) => work.conversation.checkHighlight(call, String(input.id), String(input.revision)) },
    define<{ id: string; until: number }>({ ...command, ...privateChannels, id: "copilot.agent.highlight.hide", idempotent: true,
      acts: [{ act: "edit", resource: "copilot.agent" }], description: "Dismiss a highlight in your own private Chat, or snooze it until a future instant. Returns the private delivery ID.",
      input: { type: "object", additionalProperties: false, required: ["id", "until"], properties: { id: { type: "string" }, until: { type: "integer", minimum: 0, description: "Zero to dismiss, or a future instant in Unix milliseconds." } } },
      output: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
    }, (input, call) => work.conversation.hideHighlight(call, input.id, input.until)),
    define<ConfigureCalling>({ ...command, ...privateChannels, id: "copilot.agent.call.configure", idempotent: false,
      acts: [{ act: "edit", resource: "copilot.agent" }], description: "Sets the employee's own permission to receive agent calls and the exact callback time or proposal rule they choose. Without both permission and a matching trigger, the agent leaves a private text.",
      input: { type: "object", additionalProperties: false, required: ["enabled", "onProposal", "expectedVersion"], properties: { ...callingFields, expectedVersion: { type: "integer", minimum: 0 } } }, output: calling,
    }, (input, call) => work.conversation.configure(call, input)),
    define<{ id: string; decision: CallDecision }>({ ...command, ...privateChannels, id: "copilot.agent.call.respond", idempotent: true,
      acts: [{ act: "edit", resource: "copilot.agent" }], description: "Accepts or declines the employee's own pending private agent call, or ends their accepted call. Repeating the same decision keeps its result.",
      input: { type: "object", additionalProperties: false, required: ["id", "decision"], properties: { id: { type: "string" }, decision: { enum: ["accept", "decline", "end"] } } }, output: invitation,
    }, (input, call) => work.conversation.respond(call, input.id, input.decision)),
    define<{ id: string }>({ ...query, ...privateChannels, id: "copilot.agent.call.speak", openWorld: true,
      acts: [{ act: "read", resource: "copilot.agent", reaches: ["outside"] }, { act: "spend", resource: "models.use" }], description: "Reads aloud the server's private message for a call the employee has accepted, through the organization's Copilot speech model. The call ID is the only input.",
      input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
      output: { type: "object", required: ["run", "audio", "mediaType", "size", "characters", "complete"], properties: { run: { type: "string" }, audio: { type: "string" }, mediaType: { type: "string" }, size: { type: "integer" }, characters: { type: "integer" }, complete: { type: "boolean" } } },
    }, (input, call) => work.conversation.speak(call, input.id)),

    define({
      ...query, id: "copilot.agent.status", acts: [{ act: "read", resource: "copilot.agent" }],
      description: "Reads where the caller's Workspace Agent stands in its work on its own (the Agent page): whether proactive mode is on and who set it; its state (working, idle, outside working hours, out of budget, stopped, off, not configured, suspended) with the reason; what it is doing now; when it looks next and last looked; today's model calls against its daily budget; the working hours it keeps; how many of its requests wait for the person's decision; what failed, with what to do; and what it made.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: status,
    }, (_input, call) => work.status(call), (_input, call) => agents.delegatedResource(call, "read")),

    define<{ task?: string }>({
      ...command, id: "copilot.agent.wake", idempotent: false,
      acts: [{ act: "run_once", resource: "copilot.agent", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
      description: "Wakes the caller's Workspace Agent now, outside its schedule: it reads what changed since it last looked, and with a task, works on it in the background as the person's agent, within its rules and its daily budget. What it proposes waits as requests for the person (workspace.request.list with role decider), and what it does is in identity.activity.list. Answers with the agent's status.",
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

    define<{ scope?: "organization" | "department" | "group" | "person"; targetId?: string; wakeMinutes: number; concurrency?: number }>({
      ...query, id: "copilot.wake.preview",
      acts: [{ act: "read", resource: "copilot.policy" }],
      description: "Estimates monthly proactive wake volume, expected model spend, idle zero-model-call guarantee, peak wakes per minute, and recommended queue concurrency for an organization, department, group, or person before saving a wake interval.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["wakeMinutes"],
        properties: {
          scope: { type: "string", enum: ["organization", "department", "group", "person"], description: "Scope being previewed (defaults to organization)." },
          targetId: { type: "string", minLength: 1, maxLength: 200, description: "Department id or group id when scope is department or group." },
          wakeMinutes: { type: "integer", minimum: 1, maximum: 1440, description: "Proposed proactive wake interval in minutes (1 to 1440)." },
          concurrency: { type: "integer", minimum: 1, maximum: 64, description: "Optional candidate per-organization queue concurrency (1 to 64)." },
        },
      },
      output: {
        type: "object",
        required: [
          "scope", "wakeMinutes", "affectedPeople", "workingHoursPerDay", "workingDaysPerMonth",
          "wakesPerPersonPerDay", "totalWakesPerMonth", "idleWakeModelCalls", "estimatedActiveWakeShare",
          "estimatedMonthlyTriageCalls", "estimatedMonthlyMainCalls", "estimatedMonthlySpendUsd",
          "peakWakesPerMinute", "currentConcurrency", "recommendedConcurrency", "estimatedQueueWaitSeconds",
        ],
        properties: {
          scope: { type: "string", enum: ["organization", "department", "group", "person"] },
          targetId: { type: "string" },
          wakeMinutes: { type: "integer" },
          affectedPeople: { type: "integer" },
          workingHoursPerDay: { type: "integer" },
          workingDaysPerMonth: { type: "integer" },
          wakesPerPersonPerDay: { type: "integer" },
          totalWakesPerMonth: { type: "integer" },
          idleWakeModelCalls: { type: "integer" },
          estimatedActiveWakeShare: { type: "number" },
          estimatedMonthlyTriageCalls: { type: "integer" },
          estimatedMonthlyMainCalls: { type: "integer" },
          estimatedMonthlySpendUsd: { type: "number" },
          peakWakesPerMinute: { type: "number" },
          currentConcurrency: { type: "integer" },
          recommendedConcurrency: { type: "integer" },
          estimatedQueueWaitSeconds: { type: "number" },
        },
      },
    }, (input, call) => work.previewWake(call, input)),

    define({
      ...query, id: "copilot.wake.get",
      acts: [{ act: "read", resource: "copilot.policy" }],
      description: "Reads the caller's effective proactive agent wake interval, source layer, personal override version, and the minimum wake interval floor allowed by higher scopes (Part K.7).",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object",
        required: ["effectiveSchedule", "effectiveMinutes", "source", "ownVersion", "minMinutes", "minSource"],
        properties: {
          effectiveSchedule: { type: "string" },
          effectiveMinutes: { type: "integer" },
          source: { type: "string" },
          ownMinutes: { type: "integer" },
          ownVersion: { type: "integer" },
          minMinutes: { type: "integer" },
          minSource: { type: "string" },
          locked: { type: "object", required: ["by", "reason"], properties: { by: { type: "string" }, reason: { type: "string" } } },
        },
      },
    }, (_input, call) => work.wakeSettings(call), undefined, nonGuestAvailability),

    define<{ wakeMinutes: number | null; expectedVersion: number }>({
      ...command, id: "copilot.wake.set", idempotent: true, channels: ["http", "mcp", "cli"], leftOut: { automation: personOnly },
      acts: [{ act: "set_policy", resource: "copilot.policy" }],
      description: "Sets or clears the caller's personal proactive agent wake interval in minutes (1 to 1440, or null to inherit from group/department/organization), enforcing the K.7 minimum wake interval floor and replanning immediately.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["wakeMinutes", "expectedVersion"],
        properties: {
          wakeMinutes: { type: ["integer", "null"], minimum: 1, maximum: 1440, description: "Desired wake interval in minutes (1 to 1440), or null to inherit." },
          expectedVersion: { type: "integer", minimum: 0, description: "Current personal override version returned by copilot.wake.get." },
        },
      },
      output: {
        type: "object",
        required: ["effectiveSchedule", "effectiveMinutes", "source", "ownVersion", "minMinutes", "minSource"],
        properties: {
          effectiveSchedule: { type: "string" },
          effectiveMinutes: { type: "integer" },
          source: { type: "string" },
          ownMinutes: { type: "integer" },
          ownVersion: { type: "integer" },
          minMinutes: { type: "integer" },
          minSource: { type: "string" },
          locked: { type: "object", required: ["by", "reason"], properties: { by: { type: "string" }, reason: { type: "string" } } },
        },
      },
    }, (input, call) => work.setPersonalWake(call, input), undefined, nonGuestAvailability),

  ];
}
