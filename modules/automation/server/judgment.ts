import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { personalMentionEvent } from "@open-workspace/automation-contracts/chat";
import { randomUUID } from "node:crypto";
import type { FlowDocument, FlowFinding } from "@open-workspace/automation-contracts";
import {
  agentStarterOf, CHANGES_KEPT, judgmentEvents, judgmentOperations, JUDGMENTS_KEPT, startsOnAgent, watchedFilters,
  type FlowAgentStarter, type FlowJudgmentView, type JudgmentDecision,
} from "@open-workspace/automation-contracts/judgment";
import { readFlow, walk } from "@open-workspace/automation-contracts/tree";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { FlowAgents, FlowChange, FlowJudgment } from "@open-workspace/server-core/agents";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import type { AgentWatch, AutomationRepository, DocumentFlow, DocumentRun, RunActor } from "./repository.ts";
import { matchesFilter } from "./runner.ts";
import { parseFunction } from "./verify.ts";

/*
 * The agent starter (WA4; WSA-027; decision 0033, items 2 and 3; docs/design/automation.md, section 9). A flow starts
 * on its owner's Workspace Agent's judgment: a condition in words, the events it watches and a window.
 *
 * - **Only when something changed.** Turning the flow on arms a watch (`automation_agent_watches`). An event a watch's
 *   filters take is kept with it, and one task (`automation.judgment.ask`) is queued for the end of a short burst, so
 *   that the save and the change of one edit are one question. No event, no question: a flow that waits costs nothing.
 * - **One question.** The task hands the agent, through the server core's `FLOW_AGENTS`, the condition, what changed
 *   since it last asked, what the run would do and the window. The agent answers run, at a time, proposed, no, or
 *   refused, with its reasons and sources; it decides by its person's rules whether the run may start or waits as a
 *   proposal, and keeps the decision in its activity list. A model out of reach leaves the changes waiting, and the
 *   task is tried again.
 * - **The run is the owner's,** started as any starter starts one, by the rules every starter keeps (EVT-06), named
 *   by the judgment (`judgment:<id>`), with the events the agent looked at as its input. A time the agent chose is a
 *   task that waits for it (`automation.judgment.fire`); a later judgment replaces it.
 */

export const ASK = "automation.judgment.ask";
export const FIRE = "automation.judgment.fire";
/** Events within this time are one question. A save and the change it carries arrive within a second or two of each other. */
export const BURST_MS = 5_000;
/** How much of an event's data the agent reads. */
const CHANGE_TEXT = 600;
const HOUR = 3_600_000;

export interface JudgmentOptions {
  repository: AutomationRepository;
  tasks: Tasks;
  events: Events;
  runner: {
    readableEvent(context: ExecutionContext, event: EventEnvelope): Promise<boolean>;
    runContext(run: Pick<DocumentRun, "workspace" | "actor" | "correlationId" | "event">, causation?: string): ExecutionContext;
    taskContext(run: Pick<DocumentRun, "workspace" | "actor" | "correlationId" | "event">, causation?: string): ExecutionContext;
    begin(store: AutomationRepository, flow: DocumentFlow, run: DocumentRun, looped: boolean, runsPerDay: number): Promise<"started" | "duplicate" | "loop" | "limit" | "day">;
  };
  /** The people's agents, when Copilot is installed: read when asked, since it may start after this module. */
  agents(): FlowAgents | undefined;
  runsPerDay(workspace: string): Promise<number>;
  blocked(workspace: string): Promise<readonly string[]>;
  now?(): number;
}

/** The latest instant a run may start at for changes first seen at `first`, by the window; nothing when none bounds it. */
export function untilOf(starter: FlowAgentStarter, first: number): number | undefined {
  const bounds = [
    starter.window?.hours !== undefined ? first + starter.window.hours * HOUR : undefined,
    starter.window?.until !== undefined ? Date.parse(starter.window.until) : undefined,
  ].filter((value): value is number => value !== undefined && Number.isFinite(value));
  return bounds.length ? Math.min(...bounds) : undefined;
}

/** The capabilities a definition's steps call, each once, in order. */
export function stepsOf(definition: FlowDocument): string[] {
  const found = new Set<string>();
  for (const node of walk(readFlow(definition))) if (node.kind === "call") { const parsed = parseFunction(node.function); if (parsed) found.add(parsed.id); }
  return [...found];
}

/** What changed, as the agent reads it: the event's type, subject and data cut to a length, never more. */
export function changeOf(event: EventEnvelope): FlowChange {
  const data = JSON.stringify(event.data ?? null);
  return {
    id: event.id, type: event.type, time: event.time, ...(event.subject ? { subject: event.subject } : {}),
    ...(event.subject && event.resourcetype ? { resource: { workspace: event.workspace, type: event.resourcetype, id: event.subject } } : {}),
    data: data.length <= CHANGE_TEXT ? data : `${data.slice(0, CHANGE_TEXT)}…`,
  };
}

export function startJudgments(options: JudgmentOptions) {
  const { repository, tasks, events, runner } = options;
  const now = options.now ?? Date.now;
  const asRunner = (flow: DocumentFlow, event?: EventEnvelope) =>
    runner.runContext({ workspace: flow.workspace, actor: flow.enabledBy!, correlationId: event?.correlationid ?? randomUUID(), ...(event ? { event: event.id } : {}) });

  /** What the checks before turning on find at an agent starter, beyond its shape (verify.ts): whether anyone can decide. */
  async function verify(context: ExecutionContext, definition: FlowDocument): Promise<FlowFinding[]> {
    if (!startsOnAgent(definition)) return [];
    const error = (code: string, message: string, fix: string): FlowFinding => ({ severity: "error", code, message, fix, pointer: "/document/metadata/agentStarter" });
    if (!options.agents()) return [error("agent_unavailable", "No Workspace Agent is installed here to decide when the flow runs.", "Ask an administrator to install Copilot, or choose another starter.")];
    if (context.actor.kind === "service") return [error("agent_service", "An organization's flow runs as a service account, which has no Workspace Agent to decide for it.", "Turn it on as yourself, or choose another starter.")];
    return [];
  }

  /** Arms the watch of a revision being turned on, inside its change: what it watched before and decided stays readable. */
  async function arm(store: AutomationRepository, definition: FlowDocument, workspace: string, flow: string, revision: number) {
    const starter = agentStarterOf(definition);
    const before = await store.agentWatch(workspace, flow);
    if (!starter) { if (before?.armed) await store.putAgentWatch({ ...before, armed: false, pending: [], version: before.version + 1 }); return; }
    const { planned: _planned, ...kept } = before ?? { judgments: [] as FlowJudgmentView[] };
    await store.putAgentWatch({
      ...kept, workspace, flow, revision, armed: true, starter, filters: watchedFilters(definition), armedAt: now(), pending: [], judgments: before?.judgments ?? [],
      version: (before?.version ?? 0) + 1,
    });
  }

  /** Turned off: watched events count no more and a planned run is let go; its judgments stay readable. */
  async function disarm(store: AutomationRepository, workspace: string, flow: string) {
    const before = await store.agentWatch(workspace, flow);
    if (!before?.armed) return;
    const { planned: _planned, ...kept } = before;
    await store.putAgentWatch({ ...kept, armed: false, pending: [], version: before.version + 1 });
  }

  /** Changes a watch at the version read, reading again when another change came between. */
  async function change(workspace: string, flow: string, next: (watch: AgentWatch, store: AutomationRepository) => Promise<AgentWatch | undefined>): Promise<AgentWatch | undefined> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const kept = await repository.atomically(async (store) => {
        const current = await store.agentWatch(workspace, flow);
        if (!current) return { done: true as const, watch: undefined };
        const changed = await next(structuredClone(current), store);
        if (!changed) return { done: true as const, watch: current };
        if (!await store.putAgentWatch({ ...changed, version: current.version + 1 }, current.version)) throw new WorkspaceError("conflict", "The watch changed meanwhile.");
        return { done: true as const, watch: changed };
      }).catch((problem: unknown) => {
        if (isWorkspaceError(problem) && problem.code === "conflict") return { done: false as const, watch: undefined };
        throw problem;
      });
      if (kept.done) return kept.watch;
    }
    throw new WorkspaceError("conflict", "The flow's watch changed too often at once.");
  }

  /** The flow as it runs now, when the watch still belongs to what is on. */
  async function liveFlow(watch: AgentWatch) {
    const flow = await repository.documentFlow(watch.workspace, watch.flow);
    return flow && flow.enabled && flow.enabledBy && flow.activeRevision === watch.revision ? flow : undefined;
  }

  /** Keeps a judgment with its effects in one change: the run it starts, the run it plans, the changes it took. */
  async function decide(watch: AgentWatch, flow: DocumentFlow, taken: EventEnvelope[], judged: FlowJudgment | { decision: "skipped"; reasons: string }, input: EventEnvelope[]) {
    const id = randomUUID();
    const takenIds = new Set(taken.map((event) => event.id));
    const runsPerDay = await options.runsPerDay(flow.workspace);
    const last = input.at(-1) ?? taken.at(-1);
    const record: FlowJudgmentView = {
      id, flow: flow.id, revision: watch.revision, at: now(), decision: judged.decision as JudgmentDecision, reasons: judged.reasons.slice(0, 2000),
      sources: "sources" in judged ? judged.sources.slice(0, 50) : [], changes: taken.length,
      ...("at" in judged && judged.decision === "at" && judged.at !== undefined ? { startAt: judged.at } : {}),
      ...("proposal" in judged && judged.proposal ? { proposal: judged.proposal } : {}), ...("agent" in judged && judged.agent ? { agent: judged.agent } : {}),
    };
    let planned: AgentWatch["planned"] | undefined;
    const kept = await change(watch.workspace, watch.flow, async (current, store) => {
      if (!current.armed || current.revision !== watch.revision) return undefined;
      const next: AgentWatch = { ...current, pending: current.pending.filter((event) => !takenIds.has(event.id)), askedAt: now() };
      if (record.decision === "run") {
        const run: DocumentRun = {
          id: randomUUID(), flow: flow.id, workspace: flow.workspace, revision: watch.revision, mode: "live", state: "queued", at: now(), event: `judgment:${id}`,
          correlationId: last?.correlationid ?? randomUUID(), actor: flow.enabledBy!, input,
        };
        const started = await runner.begin(store, flow, run, false, runsPerDay);
        if (started === "started") record.run = run.id;
        else record.reasons = `${record.reasons} It was not started: ${started === "day" || started === "limit" ? "the flow reached the runs your organization allows" : started}.`;
        delete next.planned;
      } else if (record.decision === "at" && record.startAt !== undefined) {
        planned = { judgment: id, at: record.startAt, input };
        next.planned = planned;
      } else if (record.decision !== "skipped") {
        // The agent decided again: a run it had planned for later no longer stands.
        delete next.planned;
      }
      next.judgments = [record, ...current.judgments].slice(0, JUDGMENTS_KEPT);
      return next;
    });
    if (!kept) return record;
    const context = asRunner(flow, last);
    if (planned) {
      await tasks.enqueue(FIRE, { flow: flow.id, judgment: id }, runner.taskContext({ workspace: flow.workspace, actor: flow.enabledBy!, correlationId: context.correlationId!, event: `judgment:${id}` }),
        { idempotencyKey: `${flow.id}:judgment:${id}`, runAfter: planned.at, priority: "batch" });
    }
    await events.publish(context, judgmentEvents.judged.type, {
      id: flow.id, revision: watch.revision, judgment: id, decision: record.decision, ...(record.startAt !== undefined ? { startAt: record.startAt } : {}),
      ...(record.run ? { run: record.run } : {}), ...(record.proposal ? { proposal: record.proposal } : {}), ...(record.agent ? { agent: record.agent.id } : {}),
    }, { subject: flow.id });
    return record;
  }

  /** A watched event: kept with the watch, and one question queued for the end of its burst. */
  async function noted(watch: AgentWatch, event: EventEnvelope) {
    const flow = await liveFlow(watch);
    if (!flow || !await runner.readableEvent(asRunner(flow, event), event)) return;
    const kept = await change(watch.workspace, watch.flow, async (current) => {
      if (!current.armed || current.revision !== watch.revision || current.pending.some((each) => each.id === event.id)) return undefined;
      return { ...current, pending: [...current.pending, event].slice(-CHANGES_KEPT) };
    });
    if (!kept) return;
    const window = Math.floor(now() / BURST_MS);
    await tasks.enqueue(ASK, { flow: flow.id }, runner.taskContext({ workspace: flow.workspace, actor: flow.enabledBy!, correlationId: event.correlationid, event: event.id }), {
      idempotencyKey: `${flow.id}:${kept.armedAt}:${window}`, runAfter: (window + 1) * BURST_MS, priority: "batch",
    });
  }

  async function watches(workspace: string, type: string) {
    // What the agent starter itself says, and the agents' own work, are not changes the agent watches.
    if (type === calendarOccurrenceDue.type || personalMentionEvent(type) || type === judgmentEvents.judged.type || type.startsWith("copilot.")) return [];
    return repository.agentWatches(workspace);
  }
  const matches = (watch: AgentWatch, event: EventEnvelope) => watch.filters.some(filter => matchesFilter(filter, event));
  events.subscribe({
    name: "automation.judgments", types: ["*"],
    async select(workspace, type, _page, selection) {
      if (selection && repository.eventInterests && !(await selection.read(repository.eventInterests)).watches) return () => false;
      const candidates = await watches(workspace, type);
      return event => candidates.some(watch => matches(watch, event));
    },
    async handle(event) {
      for (const watch of await watches(event.workspace, event.type)) if (matches(watch, event)) await noted(watch, event);
    },
  });

  tasks.define({
    kind: ASK, queue: "automation", maxAttempts: 24,
    description: "Asks a flow's owner's Workspace Agent whether the flow's condition holds, with what it watches that changed since it last asked; starts the run, plans it, or leaves it, as the agent decides.",
    async run(input: { flow: string }, { context, signal }) {
      const watch = await repository.agentWatch(context.workspace, input.flow);
      if (!watch?.armed) return { skipped: "The flow is off." };
      const flow = await liveFlow(watch);
      if (!flow) return { skipped: "The flow is off, or another revision is on." };
      if (!watch.pending.length) return { skipped: "Nothing changed since the agent last looked." };
      const taken = watch.pending;
      // A change made in a chain of work the flow already ran in is its own doing (EVT-06): the agent is not asked about it.
      const considered: EventEnvelope[] = [];
      for (const event of taken) {
        if (!await repository.documentRanInChain(flow.id, event.correlationid, event.id) && await runner.readableEvent(asRunner(flow, event), event)) considered.push(event);
      }
      const skip = (reasons: string) => decide(watch, flow, taken, { decision: "skipped", reasons }, considered);
      if (!considered.length) return { decision: (await skip("What changed was the flow's own doing.")).decision };
      if ((await options.blocked(flow.workspace)).includes("automation")) return { decision: (await skip("The organization keeps flows from running.")).decision };
      const first = Date.parse(considered[0].time);
      const until = untilOf(watch.starter, Number.isFinite(first) ? first : now());
      if (until !== undefined && until <= now()) return { decision: (await skip("The window to run in had passed when the agent would have looked.")).decision };
      const agents = options.agents();
      if (!agents) return { decision: (await skip("No Workspace Agent is installed here to decide.")).decision };
      if (flow.enabledBy!.kind === "service") return { decision: (await skip("An organization's flow has no Workspace Agent to decide for it.")).decision };
      const revision = await repository.revision(flow.workspace, flow.id, watch.revision);
      if (!revision) return { skipped: "The revision that is on is gone." };
      const previous = watch.judgments.find((entry) => entry.decision !== "skipped");
      let judged: FlowJudgment;
      try {
        judged = await agents.judge({
          flow: { id: flow.id, name: flow.name, revision: watch.revision }, condition: watch.starter.condition, steps: stepsOf(revision.definition),
          changes: considered.map(changeOf), input: considered, ...(until !== undefined ? { until } : {}),
          ...(previous ? { previous: { decision: previous.decision as FlowJudgment["decision"], reasons: previous.reasons, at: previous.at } } : {}),
        }, { ...asRunner(flow, considered.at(-1)), ...(context.localization ? { localization: context.localization } : {}) }, signal);
      } catch (problem) {
        const body = isWorkspaceError(problem) ? problem.toBody() : undefined;
        // The agent is busy, or its model out of reach: the changes wait, and the question is asked again.
        if (!body || body.code === "unavailable" || body.code === "internal" || body.code === "conflict" || (body.code === "rate_limited" && body.retryable !== false)) {
          throw new RetryLater(body?.message ?? (problem instanceof Error ? problem.message : String(problem)), 30_000);
        }
        // Nobody can decide now: proactive mode off, stopped, no model, the budget spent. Said once, with why.
        return { decision: (await skip(body.message)).decision };
      }
      const decided = await decide(watch, flow, taken, judged, considered);
      return { decision: decided.decision, ...(decided.run ? { run: decided.run } : {}) };
    },
  });

  tasks.define({
    kind: FIRE, queue: "automation", maxAttempts: 50,
    description: "Starts a flow's run at the time its owner's Workspace Agent chose, unless the agent decided again since or the flow was turned off.",
    async run(input: { flow: string; judgment: string }, { context }) {
      const watch = await repository.agentWatch(context.workspace, input.flow);
      if (!watch?.armed || watch.planned?.judgment !== input.judgment) return { skipped: "The agent decided again since, or the flow is off." };
      const left = watch.planned.at - now();
      if (left > 0) throw new RetryLater("The time the agent chose has not come yet.", left);
      const flow = await liveFlow(watch);
      if (!flow) return { skipped: "The flow is off, or another revision is on." };
      const runsPerDay = await options.runsPerDay(flow.workspace);
      let started: string | undefined;
      const planned = watch.planned;
      await change(watch.workspace, watch.flow, async (current, store) => {
        if (current.planned?.judgment !== input.judgment) return undefined;
        const last = (planned.input.at(-1) ?? undefined) as EventEnvelope | undefined;
        const run: DocumentRun = {
          id: randomUUID(), flow: flow.id, workspace: flow.workspace, revision: watch.revision, mode: "live", state: "queued", at: now(), event: `judgment:${input.judgment}`,
          correlationId: last?.correlationid ?? randomUUID(), actor: flow.enabledBy!, input: planned.input,
        };
        if (await runner.begin(store, flow, run, false, runsPerDay) === "started") started = run.id;
        const { planned: _planned, ...rest } = current;
        return { ...rest, judgments: current.judgments.map((entry) => entry.id === input.judgment && started ? { ...entry, run: started } : entry) };
      });
      return started ? { run: started } : { skipped: "The run was not started: the flow reached the runs your organization allows." };
    },
  });

  /** The capability that lists a flow's judgments, for those who may see the flow; reasons and sources for whom it runs as. */
  function capabilities(visible: (context: ExecutionContext, id: string) => Promise<{ flow: DocumentFlow }>): Capability[] {
    const definition: CapabilityDefinition = {
      id: judgmentOperations.list.id, version: 1, module: "automation", kind: "query", effect: "none", idempotent: true, execution: "inline", openWorld: false,
      acts: [{ act: "read", resource: "automation.decision" }],
      channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] }, input: judgmentOperations.list.input, output: judgmentOperations.list.output,
      description: judgmentOperations.list.description,
      leftOut: { automation: "Not a step of flows: what an agent decided about a flow is read by people and the programs acting for them." },
    };
    return [{
      definition,
      async run(input, context) {
        const { flow: id, limit } = input as { flow: string; limit?: number };
        const { flow } = await visible(context, id);
        const watch = await repository.agentWatch(context.workspace, flow.id);
        const own = (actor: RunActor | undefined) => actor?.id === context.actor.id;
        return (watch?.judgments ?? []).slice(0, limit ?? JUDGMENTS_KEPT).map((entry) => own(flow.enabledBy) || own(flow.owner as RunActor) ? entry : { ...entry, reasons: "", sources: [] });
      },
    }];
  }

  return { verify, arm, disarm, capabilities, events: Object.values(judgmentEvents) };
}

export type Judgments = ReturnType<typeof startJudgments>;
