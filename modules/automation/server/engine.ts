import { organizationGoalAddressed } from "@open-workspace/core/mention";
import { isReactionEvent } from "@open-workspace/automation-contracts/chat";
import { isFolderItemEvent } from "@open-workspace/core/files";
import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { personalMentionEvent } from "@open-workspace/automation-contracts/chat";
import { isOfficeSource } from "@open-workspace/automation-contracts/sheet-ranges";
import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { evaluate, expressionBody, isExpression, parse, type Scope } from "@open-workspace/automation-contracts/expression";
import type { AutomationRepository, Flow } from "./repository.ts";

/*
 * The engine's first step (W7; AT-33, AT-34). A flow's starter is an event; its step a capability, both from the
 * registry. When an event arrives, every enabled flow of its organization that it starts gets a run: a task of the
 * `automation` queue, so it waits, retries and fails in the open like every task. The run calls its capability
 * through the pipeline as the flow's owner, with the flow and the event as the call's idempotency key, so a retry
 * does not do it twice.
 *
 * Loops are stopped (EVT-06): what a run does carries the chain it belongs to, and a flow runs once in a chain, so
 * a flow whose step sets off its own starter runs once and not again. A flow also starts at most `perMinute` runs
 * a minute. A run that is stopped is kept, with the reason.
 */

export const RUN = "automation.flow.run";
/** How many runs one flow starts in a minute at most. */
export const PER_MINUTE = 30;

/** Fills `{{event.…}}` in a step's input from the event: alone in a string it stands for the value as it is. */
export function filled(input: unknown, event: EventEnvelope): unknown {
  const read = (path: string) => path.split(".").slice(1).reduce<unknown>((value, key) => value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined, event);
  if (typeof input === "string") {
    const whole = /^\{\{\s*(event(?:\.[A-Za-z0-9_]+)+)\s*\}\}$/.exec(input);
    if (whole) return read(whole[1]);
    return input.replace(/\{\{\s*(event(?:\.[A-Za-z0-9_]+)+)\s*\}\}/g, (_text, path: string) => { const value = read(path); return value === undefined || value === null ? "" : String(value); });
  }
  if (Array.isArray(input)) return input.map((entry) => filled(entry, event));
  if (input && typeof input === "object") return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, filled(value, event)]));
  return input;
}

/**
 * A step's input from what its author wrote: an expression is worked out, and in any other text W7's placeholders
 * are filled from the event. Each is read in the author's own text only, in one pass, so what an event or an
 * earlier step brings is a value and is never read as an expression or a placeholder itself.
 */
export function stepInput(input: unknown, event: EventEnvelope | undefined, scope: Scope): unknown {
  if (isExpression(input)) return evaluate(parse(expressionBody(input)), scope);
  if (typeof input === "string") return event ? filled(input, event) : input;
  if (Array.isArray(input)) return input.map((entry) => stepInput(entry, event, scope));
  if (input && typeof input === "object") return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, stepInput(value, event, scope)]));
  return input;
}

/** Whether an event's data has the values a starter asks for. */
export const matches = (flow: Flow, event: EventEnvelope) => Object.entries(flow.starter.where ?? {})
  .every(([field, value]) => (event.data as Record<string, unknown> | undefined)?.[field] === value);

export function startEngine(options: { repository: AutomationRepository; events: Events; tasks: Tasks; registry: CapabilityRegistry; blocked(workspace: string): Promise<readonly string[]>; migrated?(event: EventEnvelope): Promise<void>; now?: () => number }) {
  const { repository, events, tasks, registry } = options;
  const specializedStarter = (type: string) => events.definition(type)?.flowSubjectRead || type === organizationGoalAddressed || personalMentionEvent(type) || isOfficeSource(type) || isFolderItemEvent(type) || isReactionEvent(type) || type === calendarOccurrenceDue.type;
  const now = options.now ?? Date.now;

  tasks.defineQueue({ name: "automation", concurrency: 4, timeoutMs: 120_000, maxWaiting: 100_000, maxWaitingPerOrganization: 10_000, organizationShare: 2 });
  tasks.define({
    kind: RUN, queue: "automation", maxAttempts: 5,
    description: "Runs one flow for one event, as the flow's owner.",
    async run(input: { flow: string; event: string }, { context }) {
      const flow = await repository.flow(context.workspace, input.flow);
      if (!flow?.enabled) return { skipped: "The flow was switched off or deleted before it ran." };
      const event = await events.get(input.event);
      if (!event || specializedStarter(event.type)) return { skipped: "The event is no longer kept." };
      const outputs: unknown[] = [];
      for (const [index, step] of flow.steps.entries()) {
        const blocked = await options.blocked(context.workspace);
        const module = registry.definitions().find((entry) => entry.id === step.capability)?.module;
        if (blocked.includes(event.module) || (module && blocked.includes(module))) throw new WorkspaceError("forbidden", "The organization keeps this starter or step module from flows.");
        const call: ExecutionContext = { ...context, channel: "automation", correlationId: event.correlationid, causationId: event.id, idempotencyKey: `${flow.id}:${event.id}:${index}` };
        outputs.push(await registry.execute(step.capability, filled(step.input, event), call));
      }
      return { outputs };
    },
  });

  events.subscribe({
    name: "automation.flows", types: ["*"],
    // Only an event some flow starts on is handed to the engine.
    async select(workspace, type, _page, selection) {
      if (selection && repository.eventInterests && !(await selection.read(repository.eventInterests)).flows.has(type)) return () => false;
      if (specializedStarter(type)) return () => false;
      const flows = await repository.starting(workspace, type);
      return event => flows.some(flow => matches(flow, event));
    },
    async handle(event) {
      // A delivery queued before upgrade still names this subscriber. The document run's (flow, event) key
      // handles a redelivery from either subscription, including runs already recorded by W7.
      if (specializedStarter(event.type)) return;
      await options.migrated?.(event);
      for (const flow of await repository.starting(event.workspace, event.type)) {
        if (!matches(flow, event)) continue;
        await repository.atomically(async (store) => {
          const run = { id: randomUUID(), flow: flow.id, workspace: flow.workspace, event: event.id, correlationId: event.correlationid, at: now() };
          // The run's own chain set this event off: the loop stops here, and says so.
          if (await store.ranInChain(flow.id, event.correlationid, event.id)) return store.addRun({ ...run, suppressed: "loop" });
          if (await store.runsSince(flow.id, now() - 60_000) >= PER_MINUTE) return store.addRun({ ...run, suppressed: "limit" });
          const context: ExecutionContext = {
            workspace: flow.workspace, actor: { id: flow.owner.id, name: flow.owner.name, kind: "person" }, scopes: ["read", "write"], channel: "automation",
            requestId: randomUUID(), correlationId: event.correlationid, causationId: event.id,
          };
          // Joins this transaction: the run and its task are kept together. A second delivery of the event finds both.
          const task = await tasks.enqueue(RUN, { flow: flow.id, event: event.id }, context, { idempotencyKey: `${flow.id}:${event.id}` });
          return store.addRun({ ...run, task: task.id });
        });
      }
    },
  });

  /** Checks a flow against the registry before it is kept: its starter is a declared event, its steps capabilities automation may call. */
  function checked(flow: Flow) {
    if (specializedStarter(flow.starter.event)) throw new WorkspaceError("invalid_input", "Choose this resource's scoped starter in a document Flow.");
    if (!events.definitions().some((definition) => definition.type === flow.starter.event)) {
      throw new WorkspaceError("invalid_input", `${flow.starter.event} is not an event of this workspace. workspace.module.list names the events each module publishes.`);
    }
    if (!flow.steps.length) throw new WorkspaceError("invalid_input", "A flow needs a step.");
    for (const step of flow.steps) {
      const definition = registry.definitions().find((entry) => entry.id === step.capability);
      if (!definition) throw new WorkspaceError("invalid_input", `There is no capability ${step.capability}.`);
      if (!definition.channels.includes("automation")) throw new WorkspaceError("invalid_input", `${step.capability} is not offered to automation.`);
    }
    return flow;
  }
  return { checked };
}
