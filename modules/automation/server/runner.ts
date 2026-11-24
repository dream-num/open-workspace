import { workflowSchemaError } from "./schema.ts";
import { randomUUID } from "node:crypto";
import { flowEvents, type FlowDocument, type FlowRunError, type FlowStepWait, type FlowTask, type FlowTasks } from "@open-workspace/automation-contracts";
import { evaluate, expressionBody, ExpressionError, isExpression, parse, resolve, type Scope } from "@open-workspace/automation-contracts/expression";
import { taskPointer } from "@open-workspace/automation-contracts/tree";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { filled } from "./engine.ts";
import type { AutomationRepository, DocumentFlow, DocumentRun, StepRecord } from "./repository.ts";
import type { Limits } from "./verify.ts";
import { parseFunction } from "./verify.ts";

/*
 * Runs of flows kept as files (F1; FLW-030 to FLW-032; decision 0034, item 4). A run is a task of the `automation`
 * queue that interprets the revision it was started with, task by task, as Temporal's workflows run: each step is
 * one call through the pipeline as whom the run runs as, with the run and the step as its idempotency key, and what
 * it gave is kept. When the task is tried again (a service out of reach) or the run is resumed (access given back),
 * the steps already done are not called again: their outputs are read back and the run goes on from the step that
 * failed, which asks for access again as it is now.
 *
 * A test run (FLW-021) runs a draft revision as the person testing it: a step whose capability can preview only
 * previews; any other step that changes something waits for that person to confirm it, by its pointer.
 *
 * A failed step says what failed, why and what fixes it (`hint`, AGF-019). A flow whose live runs keep failing tells
 * its owner once, with `automation.flow.failing`, and is paused after the organization's limit (FLW-032).
 */

export const EXECUTE = "automation.run.execute";
const DAY = 24 * 60 * 60 * 1000;
/** The codes trying again cannot change: the run stops at the step and says why. */
const FINAL = new Set<ErrorCode>(["invalid_input", "unauthenticated", "forbidden", "not_found", "conflict", "precondition_failed", "unsupported", "not_enabled", "not_configured"]);

/** What a person does about a failed step, by the kind of failure (FLW-032). The page says it in the reader's language by `code`. */
export function hintFor(code: ErrorCode, actor: string): string {
  switch (code) {
    case "forbidden": return `Ask for access for ${actor}, then resume the run from this step.`;
    case "not_found": return `Check that it is still there and that ${actor} can open it, then resume the run.`;
    case "not_enabled": return "An administrator can turn the service on in Admin › Apps; then resume the run.";
    case "not_configured": return "An administrator has to set the service up first; then resume the run.";
    case "unavailable": case "rate_limited": return "The service did not answer after several tries. Resume the run once it is back.";
    case "invalid_input": return "The input no longer fits what the step needs. Fix the step, turn the new version on and run it again.";
    case "precondition_failed": return "A limit of your organization was reached. An administrator can raise it in Admin › Apps › Flows.";
    case "unauthenticated": return `${actor} no longer belongs to the organization. Someone who does can make a copy of the flow and turn it on.`;
    case "conflict": return "Something changed while the step ran. Resume the run to try again.";
    default: return "Resume the run to try again. If it fails again, tell an administrator.";
  }
}

/** Why a run stops before its end: waiting for a person or for an outside service, or failed. */
class Stop extends Error {
  readonly state: "waiting" | "failed";
  readonly error?: FlowRunError;
  /** What a step of the engine's own waits for, which the run says while it waits. */
  readonly wait?: EngineWait;
  constructor(state: "waiting" | "failed", error?: FlowRunError, wait?: EngineWait) {
    super(error?.message ?? state);
    this.state = state;
    this.error = error;
    this.wait = wait;
  }
}

/*
 * Steps the engine runs itself (X6): a call through an outside connection is a capability of the catalog, so that it
 * is listed, described and checked like every step, and it is run here because it needs what no capability is told:
 * which run and which step it is, so that an approval is the flow's and a callback finds its step again. The pipeline
 * is still asked whether the call may be made (`registry.check`); the step answers its output, or what it waits for.
 */
export interface EngineStepInput {
  run: DocumentRun;
  /** The step's key in its run: its pointer and, in loops, the index of each loop around it. */
  key: string;
  pointer: string;
  name: string;
  /** The task as the definition has it, with its expressions. */
  task: FlowTask;
  /** The step's input, worked out. */
  input: unknown;
  definition: FlowDocument;
  /** As whom the run runs, on the automation channel. */
  context: ExecutionContext;
  signal: AbortSignal;
}
export interface EngineWait extends FlowStepWait {
  /** Asked once the run is kept as waiting: whether what it waits for came in the meantime, so that it goes on at once. */
  came?(): Promise<boolean>;
}
export type EngineStepResult = { output: unknown } | { waiting: EngineWait };
export type EngineStep = (step: EngineStepInput) => Promise<EngineStepResult>;

type Flow = { kind: "next" } | { kind: "exit" } | { kind: "end" } | { kind: "goto"; target: string };

const entryOf = (entry: Record<string, FlowTask>): [string, FlowTask] => { const [name] = Object.keys(entry); return [name, entry[name]]; };

export interface RunnerOptions {
  repository: AutomationRepository;
  events: Events;
  tasks: Tasks;
  registry: CapabilityRegistry;
  blocked(workspace: string): Promise<readonly string[]>;
  limits(workspace: string): Promise<Limits & { runsPerDay: number; pauseAfterFailedRuns: number; pauseAfterFailingDays: number }>;
  /** The steps the engine runs itself, by their capability's id. */
  steps?: Readonly<Record<string, EngineStep>>;
  now?(): number;
}

export function startRunner(options: RunnerOptions) {
  const { repository, events, tasks, registry } = options;
  const now = options.now ?? Date.now;

  /** The context a run's work is asked for in: as whom it runs. */
  const runContext = (run: Pick<DocumentRun, "workspace" | "actor" | "correlationId" | "event">, causation?: string): ExecutionContext => ({
    workspace: run.workspace, actor: { id: run.actor.id, name: run.actor.name, kind: "person" }, scopes: ["read", "write"], channel: "automation",
    requestId: randomUUID(), correlationId: run.correlationId, ...(causation ?? run.event ? { causationId: causation ?? run.event } : {}),
  });

  const eventOf = (run: DocumentRun) => ({ id: run.id, flow: run.flow, revision: run.revision });

  /** Queues a run that is kept: its task runs it as its actor. */
  async function queueIn(store: AutomationRepository, run: DocumentRun, key: string, requester = runContext(run)) {
    const task = await tasks.enqueue(EXECUTE, { run: run.id }, requester, { idempotencyKey: key, priority: run.mode === "test" ? "interactive" : "batch" });
    const queued = { ...run, task: task.id, state: "queued" as const };
    await store.putDocumentRun(queued);
    await events.publish(runContext(run), flowEvents.queued.type, eventOf(queued), { subject: run.id });
    return { run: queued, task };
  }

  async function resume(run: DocumentRun, confirmed: string[], requester: ExecutionContext) {
    return repository.atomically(async (store) => {
      const latest = await store.documentRun(run.workspace, run.id);
      if (!latest || latest.state !== run.state || latest.task !== run.task) throw new WorkspaceError("conflict", "The run changed. Reload its history before resuming.");
      if (latest.event && latest.input === undefined) {
        throw new WorkspaceError("precondition_failed", "This run predates flow revision history. Its original task can retry, but there is no saved step input for a new run.");
      }
      const { error: _error, endedAt: _endedAt, reason: _reason, ...rest } = latest;
      return queueIn(store, { ...rest, confirmed }, `${run.id}:resume:${latest.task}`, requester);
    });
  }

  /**
   * Puts a waiting run back in its queue as whom it runs as: what a step waited for came, or its time ran out. A run
   * that no longer waits is left alone, so two wakes at once queue it once.
   */
  async function wake(workspace: string, id: string) {
    return repository.atomically(async (store) => {
      const latest = await store.documentRun(workspace, id);
      if (!latest || latest.state !== "waiting") return undefined;
      const { error: _error, endedAt: _endedAt, reason: _reason, ...rest } = latest;
      return queueIn(store, rest, `${latest.id}:wake:${latest.task}`);
    });
  }

  async function start(run: DocumentRun, requester: ExecutionContext) {
    return repository.atomically(async (store) => {
      if (!await store.addDocumentRun(run)) throw new WorkspaceError("conflict", "That run was started already.");
      return queueIn(store, run, `${run.id}:start`, requester);
    });
  }

  /** Records how a run of a live flow ended, for the flow's failing and pausing (FLW-032). */
  async function settle(run: DocumentRun) {
    if (run.mode !== "live") return;
    const limits = await options.limits(run.workspace);
    await repository.atomically(async (store) => {
      const flow = await store.documentFlow(run.workspace, run.flow);
      if (!flow) return;
      const context = runContext(run, run.id);
      if (run.state === "done") {
        if (flow.failing) { const { failing: _failing, ...rest } = flow; await store.putDocumentFlow(rest); }
        return;
      }
      if (run.state !== "failed") return;
      const at = now();
      const failing = flow.failing ? { ...flow.failing, runs: flow.failing.runs + 1, ...(run.error ? { error: run.error } : {}) } : { since: at, runs: 1, ...(run.error ? { error: run.error } : {}) };
      let next: DocumentFlow = { ...flow, failing };
      // Told once per failing flow, not once per run.
      if (!flow.failing) {
        await events.publish(context, flowEvents.failing.type, {
          id: flow.id, revision: run.revision, owner: (flow.enabledBy ?? flow.owner).id, run: run.id, code: run.error?.code ?? "internal", message: run.error?.message ?? "The run failed.",
        }, { subject: flow.id });
      }
      const byCount = limits.pauseAfterFailedRuns > 0 && failing.runs >= limits.pauseAfterFailedRuns;
      const byTime = limits.pauseAfterFailingDays > 0 && at - failing.since >= limits.pauseAfterFailingDays * DAY;
      if (flow.enabled && (byCount || byTime)) {
        const reason = byCount
          ? `Paused after ${failing.runs} failed runs in a row. The last failed because: ${run.error?.message ?? "the run failed"}`
          : `Paused after failing for ${limits.pauseAfterFailingDays} days. The last run failed because: ${run.error?.message ?? "the run failed"}`;
        next = { ...next, enabled: false, paused: { reason, at } };
        await events.publish(context, flowEvents.paused.type, { id: flow.id, owner: (flow.enabledBy ?? flow.owner).id, reason }, { subject: flow.id });
        await events.publish(context, flowEvents.disabled.type, { id: flow.id, revision: flow.activeRevision ?? run.revision }, { subject: flow.id });
      }
      await store.putDocumentFlow(next);
    });
  }

  async function end(run: DocumentRun, state: DocumentRun["state"], error?: FlowRunError, wait?: FlowStepWait) {
    const { reason: _reason, ...kept } = run;
    // A run that waits for an approval or a callback says so; any other end takes what it waited for away.
    const ended: DocumentRun = { ...kept, state, ...(state === "waiting" ? {} : { endedAt: now() }), ...(error ? { error } : {}), ...(state === "waiting" && wait ? { reason: wait.reason } : {}) };
    if (!error) delete ended.error;
    await repository.atomically(async (store) => {
      await store.putDocumentRun(ended);
      const type = state === "done" ? flowEvents.completed.type : state === "failed" ? flowEvents.failed.type : state === "cancelled" ? flowEvents.cancelled.type : undefined;
      if (type) await events.publish(runContext(run, run.id), type, eventOf(ended), { subject: run.id });
      if (state === "waiting" && wait) await events.publish(runContext(run, run.id), flowEvents.waiting.type, { ...eventOf(ended), for: wait.for, connection: wait.connection }, { subject: run.id });
    });
    await settle(ended);
    return ended;
  }

  tasks.define({
    kind: EXECUTE, queue: "automation", maxAttempts: 5,
    description: "Runs a flow kept as a file, step by step, as whom it runs as; a step already done is not done again.",
    async run(input: { run: string }, { context, task, signal }) {
      const kept = await repository.documentRun(context.workspace, input.run);
      if (!kept) return { skipped: "The run is no longer kept." };
      if (kept.state === "done" || kept.state === "cancelled" || kept.state === "suppressed") return { state: kept.state };
      if (kept.mode === "live") {
        const flow = await repository.documentFlow(kept.workspace, kept.flow);
        if (!flow) return { state: (await end(kept, "cancelled", { code: "not_found", message: "The flow was deleted before the run ended." })).state };
      }
      const revision = await repository.revision(kept.workspace, kept.flow, kept.revision);
      if (!revision) return { state: (await end(kept, "failed", { code: "not_found", message: "The revision this run was started with is no longer kept." })).state };
      const malformed = workflowSchemaError(revision.definition);
      if (malformed) return { state: (await end(kept, "failed", { code: "invalid_input", message: `The saved flow revision is invalid: ${malformed.pointer} ${malformed.message}.` })).state };
      let run: DocumentRun = { ...kept, state: "running", task: task.id };
      await repository.atomically(async (store) => {
        await store.putDocumentRun(run);
        if (kept.state === "queued") await events.publish(runContext(run, run.id), flowEvents.started.type, eventOf(run), { subject: run.id });
      });
      const limits = await options.limits(run.workspace);
      const recorded = new Map((await repository.steps(run.id)).map((step) => [step.key, step]));
      let position = Math.max(0, ...[...recorded.values()].map((step) => step.position));
      let counted = 0;
      let ai = 0;
      const definition = revision.definition;
      /** The same, under a name a step's capability definition does not hide. */
      const flowDocument = definition;
      const legacy = await repository.flow(run.workspace, run.flow);
      const inherited = legacy?.createdAt === run.revision && await repository.isFileBacked(run.workspace, run.flow);
      const workflowInput = run.input ?? (definition.schedule ? [] : {});
      const state = { context: {} as Record<string, unknown> };
      const last = task.attempts >= task.maxAttempts;

      const scopeOf = (variables: Record<string, unknown>, input: unknown): Scope => ({
        input,
        variables: {
          context: state.context, input,
          workflow: { id: run.id, input: workflowInput, definition: { document: definition.document }, startedAt: { epoch: { ms: run.at } } },
          runtime: { name: "Open Workspace", version: "1.0.0" }, secrets: {},
          ...variables,
        },
      });
      const exported = (task: FlowTask, output: unknown, variables: Record<string, unknown>) => {
        const as = task.export?.as;
        if (typeof as === "string" && isExpression(as)) {
          const next = evaluate(parse(expressionBody(as)), { ...scopeOf(variables, output), variables: { ...scopeOf(variables, output).variables, output } });
          if (next && typeof next === "object" && !Array.isArray(next)) state.context = next as Record<string, unknown>;
        }
      };
      const keyOf = (pointer: string, iteration: number[]) => iteration.length ? `${pointer}#${iteration.join(".")}` : pointer;
      const record = async (step: StepRecord) => { recorded.set(step.key, step); await repository.putStep(step); };
      const fresh = (key: string, pointer: string, name: string, iteration: number[]): StepRecord => {
        const found = recorded.get(key);
        return found ?? { run: run.id, key, position: ++position, pointer, name, iteration, state: "queued", attempt: 0 };
      };
      const fail = (code: ErrorCode, message: string, detail?: string, hint?: string): FlowRunError => ({ code, message, ...(detail ? { detail } : {}), hint: hint ?? hintFor(code, run.actor.name) });
      const condition = (source: unknown, variables: Record<string, unknown>, at: string) => {
        if (typeof source !== "string") return true;
        try { return Boolean(isExpression(source) ? evaluate(parse(expressionBody(source)), scopeOf(variables, null)) : source === "true"); } catch (problem) {
          throw new Stop("failed", fail("invalid_input", `The condition at ${at} could not be worked out: ${problem instanceof Error ? problem.message : String(problem)}`));
        }
      };

      async function sequence(list: FlowTasks, at: string, variables: Record<string, unknown>, iteration: number[]): Promise<"next" | "end"> {
        let index = 0;
        let jumps = 0;
        while (index < list.length) {
          if (signal.aborted) throw new WorkspaceError("unavailable", "The run was asked to stop.");
          const [name, task] = entryOf(list[index]);
          const pointer = taskPointer(at, index, name);
          const flow = await one(name, task, pointer, variables, iteration);
          const directive = flow.kind === "goto" ? flow.target : flow.kind === "next" ? task.then : flow.kind;
          if (directive === "end") return "end";
          if (directive === "exit") return "next";
          if (!directive || directive === "continue") { index += 1; continue; }
          const target = list.findIndex((entry) => entryOf(entry)[0] === directive);
          if (target < 0) throw new Stop("failed", fail("invalid_input", `${name} goes on to ${directive}, which is not a step of its list.`));
          // A definition that jumps back and forth for ever is stopped, as the loop limit stops a long list.
          if (++jumps > limits.loop) throw new Stop("failed", fail("precondition_failed", `The flow went round more than ${limits.loop} times at ${name}.`));
          index = target;
        }
        return "next";
      }

      async function one(name: string, task: FlowTask, pointer: string, variables: Record<string, unknown>, iteration: number[]): Promise<Flow> {
        if (++counted > limits.steps) throw new Stop("failed", fail("precondition_failed", `The run reached ${limits.steps} steps, the most your organization allows in one run.`));
        const key = keyOf(pointer, iteration);
        const known = recorded.get(key);
        if (known?.state === "skipped") return { kind: "next" };
        if (task.if !== undefined && known?.state !== "done" && !condition(task.if, variables, pointer)) {
          await record({ ...fresh(key, pointer, name, iteration), state: "skipped", startedAt: now() });
          return { kind: "next" };
        }
        if ("call" in task) return call(name, task as FlowTask & { call: string; with?: Record<string, unknown> }, pointer, key, variables, iteration);
        if ("switch" in task) {
          if (known?.state === "done") return known.path ? { kind: "goto", target: (known.output as { then: string }).then } : { kind: "next" };
          for (const rule of (task as { switch: Record<string, { when?: string; then: string }>[] }).switch) {
            const [caseName, value] = entryOf(rule as Record<string, FlowTask>) as unknown as [string, { when?: string; then: string }];
            if (value.when === undefined || condition(value.when, variables, pointer)) {
              await record({ ...fresh(key, pointer, name, iteration), state: "done", attempt: 1, startedAt: now(), durationMs: 0, path: caseName, output: { case: caseName, then: value.then } });
              return value.then === "continue" ? { kind: "next" } : value.then === "exit" || value.then === "end" ? { kind: value.then } : { kind: "goto", target: value.then };
            }
          }
          await record({ ...fresh(key, pointer, name, iteration), state: "done", attempt: 1, startedAt: now(), durationMs: 0 });
          return { kind: "next" };
        }
        if ("for" in task) {
          const loop = (task as { for: { in: string; each?: string; at?: string }; while?: string; do: FlowTasks }).for;
          let list: unknown;
          try { list = isExpression(loop.in) ? evaluate(parse(expressionBody(loop.in)), scopeOf(variables, null)) : loop.in; } catch (problem) {
            throw new Stop("failed", fail("invalid_input", `The list ${name} goes through could not be worked out: ${problem instanceof Error ? problem.message : String(problem)}`));
          }
          const items = Array.isArray(list) ? list : list === null ? [] : typeof list === "object" ? Object.values(list as object) : undefined;
          if (!items) throw new Stop("failed", fail("invalid_input", `${name} goes through a list, and was given ${typeof list}.`));
          if (items.length > limits.loop) throw new Stop("failed", fail("precondition_failed", `${name} would go through ${items.length} items; your organization allows ${limits.loop}.`));
          const body = (task as { do: FlowTasks }).do ?? [];
          const each = loop.each ?? "item";
          const at = loop.at ?? "index";
          for (const [index, item] of items.entries()) {
            const inner = { ...variables, [each]: item, [at]: index };
            if ((task as { while?: string }).while !== undefined && !condition((task as { while?: string }).while, inner, pointer)) break;
            const ended = await sequence(body, `${pointer}/do`, inner, [...iteration, index]);
            if (ended === "end") return { kind: "end" };
          }
          await record({ ...fresh(key, pointer, name, iteration), state: "done", attempt: 1, startedAt: known?.startedAt ?? now(), output: { count: items.length } });
          return { kind: "next" };
        }
        if ("do" in task) {
          const ended = await sequence((task as { do: FlowTasks }).do ?? [], `${pointer}/do`, variables, iteration);
          return ended === "end" ? { kind: "end" } : { kind: "next" };
        }
        if ("set" in task) {
          if (known?.state === "done") { exported(task, known.output, variables); return { kind: "next" }; }
          let value: unknown;
          try { value = resolve((task as { set: unknown }).set, scopeOf(variables, null)); } catch (problem) {
            throw new Stop("failed", fail("invalid_input", `${name} could not work out its values: ${problem instanceof Error ? problem.message : String(problem)}`));
          }
          await record({ ...fresh(key, pointer, name, iteration), state: "done", attempt: 1, startedAt: now(), durationMs: 0, output: value });
          exported(task, value, variables);
          return { kind: "next" };
        }
        if ("raise" in task) {
          const raised = (task as { raise: { error: { type: string; status: number; title?: string; detail?: string } } }).raise.error;
          const code: ErrorCode = raised.status === 403 ? "forbidden" : raised.status === 404 ? "not_found" : raised.status === 409 ? "conflict" : raised.status >= 500 ? "internal" : "invalid_input";
          const error = fail(code, raised.title ?? `${name} stopped the flow.`, raised.detail);
          await record({ ...fresh(key, pointer, name, iteration), state: "failed", attempt: 1, startedAt: now(), error });
          throw new Stop("failed", error);
        }
        throw new Stop("failed", fail("unsupported", `${name} is a kind of step this workspace does not run yet.`));
      }

      async function call(name: string, task: FlowTask & { call: string; with?: Record<string, unknown> }, pointer: string, key: string, variables: Record<string, unknown>, iteration: number[]): Promise<Flow> {
        const known = recorded.get(key);
        if (known?.state === "done") { exported(task, known.output, variables); return { kind: "next" }; }
        const parsed = parseFunction(task.call);
        const definition = parsed && registry.definitions().find((entry) => entry.id === parsed.id);
        if (!parsed || !definition || (!inherited && parsed.version !== definition.version)) {
          const error = fail("not_found", `The pinned function ${task.call} is unavailable. Check its version and module.`);
          await record({ ...fresh(key, pointer, name, iteration), state: "failed", attempt: (known?.attempt ?? 0) + 1, startedAt: now(), error });
          throw new Stop("failed", error);
        }
        if (parsed.id.startsWith("automation.ai.") && ++ai > limits.aiSteps) throw new Stop("failed", fail("precondition_failed", `The run reached ${limits.aiSteps} AI steps, the most your organization allows in one run.`));
        let input: unknown;
        try {
          const event = Array.isArray(workflowInput) ? workflowInput[0] as EventEnvelope | undefined : undefined;
          // W7's placeholders read the event that started the run, as they always did.
          const placeholders = event ? filled(task.with ?? {}, event) : task.with ?? {};
          input = inherited ? placeholders : resolve(placeholders, scopeOf(variables, null));
        } catch (problem) {
          const error = fail("invalid_input", `${name}'s input could not be worked out: ${problem instanceof ExpressionError || problem instanceof Error ? problem.message : String(problem)}`);
          await record({ ...fresh(key, pointer, name, iteration), state: "failed", attempt: (known?.attempt ?? 0) + 1, startedAt: now(), error });
          throw new Stop("failed", error);
        }
        // A test run changes nothing without the person's say: a step that can preview previews, another waits.
        const preview = run.mode === "test" && definition.kind === "command" && definition.preview === true;
        if (run.mode === "test" && definition.kind === "command" && !preview && !run.confirmed?.includes(pointer)) {
          await record({ ...fresh(key, pointer, name, iteration), state: "waiting", confirm: true, input, startedAt: now() });
          throw new Stop("waiting");
        }
        // A step that waited goes on as the attempt it was: what it waited for is not a failure to count.
        const waited = known?.state === "waiting" && known.wait !== undefined;
        const started = waited && known.startedAt !== undefined ? known.startedAt : now();
        const attempt = waited ? Math.max(1, known.attempt) : (known?.attempt ?? 0) + 1;
        const { wait: _wait, ...base } = fresh(key, pointer, name, iteration);
        await record({ ...base, state: "running", attempt, startedAt: started, input, ...(preview ? { preview: true as const } : {}) });
        try {
          if ((await options.blocked(run.workspace)).includes(definition.module)) throw new WorkspaceError("forbidden", `The organization keeps ${definition.module} from flows.`);
          const asked: ExecutionContext = { ...context, channel: "automation", correlationId: run.correlationId, causationId: run.event ?? run.id };
          const engine = options.steps?.[parsed.id];
          let output: unknown;
          if (engine) {
            // The pipeline is asked whether the call may be made as it is now; the engine then makes it itself.
            const { refusal } = await registry.check(parsed.id, input, asked);
            if (refusal) throw new WorkspaceError(refusal.code, refusal.message);
            const result = await engine({ run, key, pointer, name, task, input, definition: flowDocument, context: asked, signal });
            if ("waiting" in result) {
              const { came: _came, ...wait } = result.waiting;
              // Not the wait of a test run for its person's confirmation, which was given before the step ran.
              const { confirm: _confirm, ...unconfirmed } = base;
              await record({ ...unconfirmed, state: "waiting", attempt, startedAt: started, input, wait });
              throw new Stop("waiting", undefined, result.waiting);
            }
            output = result.output;
          } else {
            output = await registry.execute(parsed.id, input, { ...asked, idempotencyKey: `${run.id}:${key}`, ...(preview ? { preview: true as const } : {}) });
          }
          await record({ ...base, state: "done", attempt, startedAt: started, durationMs: now() - started, input, output: output === undefined ? null : JSON.parse(JSON.stringify(output)), ...(preview ? { preview: true as const } : {}) });
          exported(task, output, variables);
          return { kind: "next" };
        } catch (problem) {
          if (problem instanceof Stop) throw problem;
          if (problem instanceof RetryLater && !last) {
            await record({ ...fresh(key, pointer, name, iteration), state: "retrying", attempt, startedAt: started, input, error: fail("unavailable", problem.message) });
            throw problem;
          }
          const code: ErrorCode = isWorkspaceError(problem) ? problem.code : problem instanceof RetryLater ? "unavailable" : "internal";
          const message = problem instanceof Error ? problem.message : String(problem);
          // A refusal that says what to do next is believed: it knows more than the code does (AGF-019).
          const error = fail(code, message, undefined, isWorkspaceError(problem) ? problem.toBody().hint : undefined);
          // What trying again may change is tried again, with the queue's backoff, before the run is called failed.
          if (!FINAL.has(code) && !last) {
            await record({ ...fresh(key, pointer, name, iteration), state: "retrying", attempt, startedAt: started, input, error });
            throw problem;
          }
          await record({ ...fresh(key, pointer, name, iteration), state: "failed", attempt, startedAt: started, durationMs: now() - started, input, error });
          throw new Stop("failed", error);
        }
      }

      try {
        await sequence(definition.do, "/do", {}, []);
      } catch (problem) {
        if (problem instanceof Stop) {
          run = await end(run, problem.state, problem.error, problem.wait);
          // What the step waits for may have come while the run was being kept as waiting: then it goes on now.
          if (problem.state === "waiting" && await problem.wait?.came?.()) await wake(run.workspace, run.id);
          if (problem.state === "failed") throw new WorkspaceError(problem.error && FINAL.has(problem.error.code) ? problem.error.code : "precondition_failed", problem.message);
          return { state: run.state };
        }
        throw problem;
      }
      run = await end(run, "done");
      return { state: run.state, context: state.context };
    },
  });

  /** Hands an event to the flows kept as files it starts, as their owners (EVT-06: loops and pace are stopped). */
  async function starting(event: EventEnvelope, migratedOnly = false) {
    if ((await options.blocked(event.workspace)).includes(event.type.split(".")[0])) return;
    for (const flow of await repository.startingDocuments(event.workspace, event.type)) {
      if (flow.activeRevision === undefined || !flow.enabledBy) continue;
      const migrated = await repository.isFileBacked(flow.workspace, flow.id);
      if (migratedOnly && !migrated) continue;
      const revision = await repository.revision(flow.workspace, flow.id, flow.activeRevision);
      const filter = (revision?.definition.schedule as { on?: { one?: { with?: Record<string, unknown> } } } | undefined)?.on?.one?.with;
      if (!revision || !filter || !matchesFilter(filter, event)) continue;
      const limits = await options.limits(flow.workspace);
      const at = now();
      const run: DocumentRun = {
        id: randomUUID(), flow: flow.id, workspace: flow.workspace, revision: flow.activeRevision, mode: "live", state: "queued", at, event: event.id,
        correlationId: event.correlationid, actor: flow.enabledBy, input: [event],
      };
      await repository.atomically(async (store) => {
        let reason: string | undefined;
        if (await store.documentRanInChain(flow.id, event.correlationid, event.id)) reason = "loop";
        else if (await store.documentRunsSince(flow.id, at - 60_000) >= PER_MINUTE) reason = "limit";
        else if (await store.documentRunsSince(flow.id, at - DAY) >= limits.runsPerDay) reason = "day";
        if (reason) {
          if (await store.addDocumentRun({ ...run, state: "suppressed", reason }) && migrated) {
            await store.addRun({ id: run.id, workspace: run.workspace, flow: run.flow, correlationId: run.correlationId, event: event.id, at,
              suppressed: reason === "loop" ? "loop" : "limit" });
          }
        } else if (await store.addDocumentRun(run)) {
          const { task } = await queueIn(store, run, `${flow.id}:${event.id}`);
          if (migrated) await store.addRun({ id: run.id, workspace: run.workspace, flow: run.flow, correlationId: run.correlationId, event: event.id, at, task: task.id });
        }
      });
    }
  }

  /**
   * Starts the run of one planned occurrence of a flow on a schedule, inside the change that plans the next one. The
   * occurrence's local time is what the run is named by, so it is added at most once per flow whatever asks again: a
   * task tried again, a server that came back, a rule turned on anew (GLB-032). `suppress` records it as not run.
   */
  async function scheduled(store: AutomationRepository, flow: DocumentFlow, planned: { occurrence: string; at: string; timeZone: string }, runsPerDay: number, suppress?: "expired") {
    if (flow.activeRevision === undefined || !flow.enabledBy) return "off" as const;
    const at = now();
    const run: DocumentRun = {
      id: randomUUID(), flow: flow.id, workspace: flow.workspace, revision: flow.activeRevision, mode: "live", state: "queued", at, event: `schedule:${planned.occurrence}`,
      correlationId: randomUUID(), actor: flow.enabledBy, input: { schedule: planned },
    };
    let reason: string | undefined = suppress;
    if (!reason && await store.documentRunsSince(flow.id, at - 60_000) >= PER_MINUTE) reason = "limit";
    else if (!reason && await store.documentRunsSince(flow.id, at - DAY) >= runsPerDay) reason = "day";
    if (reason) return await store.addDocumentRun({ ...run, state: "suppressed", reason }) ? reason as "expired" | "limit" | "day" : "duplicate" as const;
    if (!await store.addDocumentRun(run)) return "duplicate" as const;
    await queueIn(store, run, `${flow.id}:${run.event}`);
    return "started" as const;
  }

  return { start, resume, wake, end, starting, scheduled, runContext };
}

/** How many runs one flow starts in a minute at most, as W7's flows. */
export const PER_MINUTE = 30;

/** Whether an event is one a starter's filter takes: its type, and every attribute and field of data it names. */
export function matchesFilter(filter: Record<string, unknown>, event: EventEnvelope) {
  return Object.entries(filter).every(([attribute, wanted]) => {
    if (attribute === "data") {
      return Object.entries((wanted ?? {}) as Record<string, unknown>).every(([field, value]) => (event.data as Record<string, unknown> | undefined)?.[field] === value);
    }
    return (event as unknown as Record<string, unknown>)[attribute] === wanted;
  });
}
