import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";
import type { ResourceRef } from "@open-workspace/core/resource";

/*
 * Flows and the Workspace Agent (WA4; WSA-027 to WSA-029; decision 0033; docs/design/automation.md, section 9). A flow
 * stays data that runs the same way every time; the agent brings judgment where the flow asks for it:
 *
 * - **The agent starter.** The flow starts on its owner's agent's judgment: a condition in words, the events it
 *   watches and a window. The events are the DSL's own event consumption, `schedule.on.any` (or `one`), each a filter
 *   as an event starter's; the condition and the window are kept beside them at `document.metadata.agentStarter`,
 *   where export and import carry them, as a schedule's zone is. The engine asks the agent only when a watched event
 *   arrives, with what changed since it last asked: no event, no question, so a flow that waits costs nothing.
 * - **The agent step** is Copilot's capability `copilot.agent.step`: a task in words, the tools the agent may use and
 *   the shape of its answer, which the next steps read as `answer`.
 */

/** Where a definition keeps its agent starter. */
export const AGENT_STARTER_KEY = "agentStarter";
/** The agent step, a capability of the Copilot module that flows call like any other. */
export const AGENT_STEP = "copilot.agent.step";
/** The most a condition says, in characters. */
export const CONDITION_LIMIT = 1000;
/** The longest window, in hours: the 30 days a run waits at most (`automation.waitDays`). */
export const WINDOW_HOURS_LIMIT = 720;
/** How many of a flow's judgments are kept, newest first. */
export const JUDGMENTS_KEPT = 20;
/** How many changes wait for the agent's next look at most: the oldest are let go first. */
export const CHANGES_KEPT = 20;

/** The agent starter: when the flow's owner's agent decides it should run. */
export interface FlowAgentStarter {
  /** The condition in words: "when the customer has signed and legal has approved". */
  condition: string;
  /**
   * When the run may start once the condition holds: within `hours` of the change the agent was asked about, and not
   * after `until` (RFC 3339). Left out: as soon as it holds.
   */
  window?: { hours?: number; until?: string };
}

/** The agent starter a definition has, when it has one with a condition. */
export function agentStarterOf(definition: { document?: { metadata?: Record<string, unknown> } } | undefined): FlowAgentStarter | undefined {
  const found = definition?.document?.metadata?.[AGENT_STARTER_KEY] as Partial<FlowAgentStarter> | undefined;
  if (!found || typeof found !== "object" || typeof found.condition !== "string" || !found.condition.trim()) return undefined;
  const window = found.window && typeof found.window === "object" ? found.window : undefined;
  return {
    condition: found.condition.trim(),
    ...(window && (typeof window.hours === "number" || typeof window.until === "string")
      ? { window: { ...(typeof window.hours === "number" ? { hours: window.hours } : {}), ...(typeof window.until === "string" ? { until: window.until } : {}) } } : {}),
  };
}

/** Whether a definition says it starts on its agent's judgment, whatever else it says. */
export const startsOnAgent = (definition: { document?: { metadata?: Record<string, unknown> } } | undefined) =>
  definition?.document?.metadata?.[AGENT_STARTER_KEY] !== undefined;

/** The events an agent starter watches: the filters of `schedule.on.any`, or the one of `schedule.on.one`. */
export function watchedFilters(definition: { schedule?: unknown } | undefined): Record<string, unknown>[] {
  const on = (definition?.schedule as { on?: { any?: unknown; one?: { with?: unknown } } } | undefined)?.on;
  if (!on) return [];
  const filters = Array.isArray(on.any) ? on.any.map((entry) => (entry as { with?: unknown } | undefined)?.with) : [on.one?.with];
  return filters.filter((filter): filter is Record<string, unknown> => Boolean(filter) && typeof filter === "object" && !Array.isArray(filter));
}

/** What the agent decided, as the flow keeps it (WSA-027): see `FlowJudgment` of the server core. */
export const judgmentDecisions = ["run", "at", "proposed", "no", "refused", "skipped"] as const;
export type JudgmentDecision = (typeof judgmentDecisions)[number];

/** One time the agent was asked about a flow, and what it decided. */
export interface FlowJudgmentView {
  id: string;
  flow: string;
  /** The revision that was on. */
  revision: number;
  at: number;
  /** `skipped` when nobody could decide: no agent, proactive mode off, stopped, out of budget. */
  decision: JudgmentDecision;
  /** For `at`: when the run starts. */
  startAt?: number;
  reasons: string;
  sources: ResourceRef[];
  /** How many changes the agent was shown. */
  changes: number;
  proposal?: string;
  /** The run it started, once started. */
  run?: string;
  /** The agent that decided: "Mochi · Ada's agent". */
  agent?: { id: string; name: string };
}

const id = { type: "string", minLength: 1 };
const text = { type: "string" };
const resource: JsonSchema = { type: "object", required: ["workspace", "type", "id"], properties: { workspace: text, type: text, id: text } };
const judgmentView: JsonSchema = {
  type: "object", required: ["id", "flow", "revision", "at", "decision", "reasons", "sources", "changes"],
  properties: {
    id, flow: id, revision: { type: "integer" }, at: { type: "integer" }, decision: { enum: [...judgmentDecisions] }, startAt: { type: "integer" },
    reasons: text, sources: { type: "array", items: resource }, changes: { type: "integer", minimum: 0 }, proposal: text, run: text,
    agent: { type: "object", required: ["id", "name"], properties: { id: text, name: text } },
  },
};

export const judgmentOperations = {
  list: {
    id: "automation.judgment.list",
    description: "What the owner's Workspace Agent decided each time a flow that starts on its judgment was asked, newest first: run, at a time, proposed to its person, not yet, refused by its rules, or skipped with why, each with its reasons, the sources it read and the run it started. For the flows the caller may see.",
    input: { type: "object", additionalProperties: false, required: ["flow"], properties: { flow: { ...id, description: "The flow's id." }, limit: { type: "integer", minimum: 1, maximum: JUDGMENTS_KEPT } } },
    output: { type: "array", items: judgmentView },
  },
} as const satisfies Record<string, Pick<CapabilityDefinition, "id" | "description" | "input" | "output">>;

export const judgmentEvents = {
  judged: {
    type: "automation.flow.judged", version: 1, resource: "automation.flow",
    description: "A flow's owner's Workspace Agent was asked whether the flow should run, after something it watches changed: it decided to run it now (run), at a time inside the window (at), to propose it to its person (proposed), not yet (no), or its rules forbade a step (refused); skipped says nobody could decide. Read the reasons with automation.judgment.list.",
    data: {
      type: "object", required: ["id", "revision", "judgment", "decision"],
      properties: {
        id: { ...id, description: "The flow's id." }, revision: { type: "integer" }, judgment: id, decision: { enum: [...judgmentDecisions] },
        startAt: { type: "integer", description: "For at: when the run starts, in milliseconds." }, run: { ...text, description: "The run it started." },
        proposal: { ...text, description: "The proposal the run waits as." }, agent: { ...text, description: "The agent's id." },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;
