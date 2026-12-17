import { businessScopeValid, currentRisk } from "./business-constraints.ts";
import { goalRunId, startsOnGoal, type AddressedGoals } from "./addressed-goals.ts";
import { AUTOMATION_EXTERNAL_REF_CAPABILITIES, TRACE_REFS_DRIVERS_EVENTS } from "@open-workspace/core/trace-propagation";
import { organizationGoalAddressed, type OrganizationGoalReceipt } from "@open-workspace/core/mention";
import { chatPlatformEvents, ownMentionReceived } from "@open-workspace/core/chat-platform-installations";
import { chatStarter, isReactionEvent, needsPersonalActivation, ownMentionSource } from "@open-workspace/automation-contracts/chat";
import { workflowSchemaError } from "./schema.ts";
import { createHash, randomUUID } from "node:crypto";
import { flowEvents, type FlowDocument, type FlowRunError, type FlowStepWait, type FlowTask, type FlowTasks } from "@open-workspace/automation-contracts";
import { evaluate, expressionBody, ExpressionError, isExpression, parse, resolve, type Scope } from "@open-workspace/automation-contracts/expression";
import { taskPointer } from "@open-workspace/automation-contracts/tree";
import { dslError, durableEvents, durationParts, type FlowCaughtError, type FlowStepAwait } from "@open-workspace/automation-contracts/durable";
import { calendarOffsetOf } from "@open-workspace/automation-contracts/calendar";
import { readableReaction } from "./chat-starter.ts";
import { isFolderItemEvent } from "@open-workspace/core/files";
import type { Documents } from "@open-workspace/server-core/documents";
import { folderSubscriptions } from "./folder-items.ts";
import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { currentDeadline } from "./calendar-offsets.ts";
import { startsOnTable } from "@open-workspace/automation-contracts/tables";
import { isOfficeSource, isSheetRangeEvent, matchesSheet, sheetWatch, type SheetChange } from "@open-workspace/automation-contracts/sheet-ranges";
import { sheetSubscriptions } from "./sheet-ranges.ts";
import { startsOnAgent } from "@open-workspace/automation-contracts/judgment";
import { addDays, createTimeService, dateOf, instant, type ITimeService } from "@open-workspace/intl/time";
import type { StageTimeClass } from "@open-workspace/core/outcomes-stages";
import { parseTraceparent } from "@open-workspace/core/trace-propagation";
import { recordCrossSystemSpan, resolveOutboundTrace, type CrossSystemTracesRepository } from "@open-workspace/server-core/trace-propagation";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { requestPage, type RequestRef } from "@open-workspace/core/request";
import { askFirst, askedInPerson, fingerprintOf, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { organizationTaskReviewReason } from "@open-workspace/server-core/service-accounts";
import { filled, stepInput } from "./engine.ts";
import { addDuration } from "./durations.ts";
import type { AutomationRepository, DocumentFlow, DocumentRun, RunActor, RunWait, StepRecord } from "./repository.ts";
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

const organizationActions = new Set(["mail.message.send", "mail.message.reply", "mail.message.forward", "mail.draft.send",
  "calendar.event.create", "calendar.event.update", "calendar.event.delete", "calendar.event.respond", "calendar.event.import"]);

export const EXECUTE = "automation.run.execute";
/** Ends a step's wait when its time comes: a `wait` is over, a `listen` or a decision gives up (F3). Defined in durable.ts. */
export const WAIT_EXPIRE = "automation.wait.expire";
const DAY = 24 * 60 * 60 * 1000;
/** An older queued personal run cannot spend a new activation's consent. */
function stillPersonal(flow: DocumentFlow | undefined, run: DocumentRun) {
  return Boolean(flow?.enabled && run.personalActivation && flow.personalActivation === run.personalActivation
    && flow.activeRevision === run.revision && flow.enabledBy?.id === run.actor.id);
}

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

/** Why a run stops before its end: waiting for a person, a time, an event or an outside service, or failed. */
class Stop extends Error {
  readonly state: "waiting" | "failed";
  readonly error?: FlowRunError;
  /** What a step of the engine's own waits for, which the run says while it waits. */
  readonly wait?: EngineWait;
  /** What a step of a durable run waits for (F3). */
  readonly awaiting?: EngineAwait;
  /** The step that failed, by its key: a `catch` records it, so that a run read again fails there again without calling. */
  key?: string;
  /** The failure was a wait whose time ran out: the DSL's timeout error. */
  timeout?: boolean;
  /**
   * For a wait for a request (AP3): the refusal that carries it, which the run's task is refused with in turn, so that
   * the task itself waits for the decision as whom it runs as, an app's or a service account's, and goes on with it.
   */
  refusal?: WorkspaceError;
  constructor(state: "waiting" | "failed", error?: FlowRunError, wait?: EngineWait, awaiting?: EngineAwait) {
    super(error?.message ?? state);
    this.state = state;
    this.error = error;
    this.wait = wait;
    this.awaiting = awaiting;
  }
}

/*
 * Steps the engine runs itself (X6): a call through an outside connection is a capability of the catalog, so that it
 * is listed, described and checked like every step, and it is run here because it needs what no capability is told:
 * which run and which step it is, so that an approval is the flow's and a callback finds its step again. The pipeline
 * is still asked whether the call may be made (`registry.claim`), which asks first where a rule says so; the step answers
 * its output, or what it waits for.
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
/** What a step of a durable run waits for, with whether it came meanwhile (F3). */
export interface EngineAwait extends FlowStepAwait { came?(): Promise<boolean> }
export type EngineStepResult = { output: unknown } | { waiting: EngineWait } | { awaiting: EngineAwait };
export type EngineStep = (step: EngineStepInput) => Promise<EngineStepResult>;

/**
 * The request for a confirmation a step's refusal carries, waiting for its person or for the administrators who
 * answer for a service account (AGP-034): what a flow's run waits for. A request for access is someone else's to
 * grant and the step fails with it, as it says how to ask.
 */
function confirmationOf(problem: unknown): { request: RequestRef; resolution: "approve_yourself" | "ask_admin" | "ask_resource_owner" } | undefined {
  if (!isWorkspaceError(problem) || problem.code !== "forbidden") return undefined;
  const detail = problem.toBody().detail as { resolution?: string; request?: Partial<RequestRef> } | undefined;
  const request = detail?.request;
  if (!request || typeof request.id !== "string" || request.state !== "waiting") return undefined;
  if (detail?.resolution !== "approve_yourself" && detail?.resolution !== "ask_admin" && !(detail?.resolution === "ask_resource_owner" && request.kind === "confirmation")) return undefined;
  return { request: { id: request.id, state: "waiting", link: typeof request.link === "string" ? request.link : requestPage(request.id), ...(typeof request.expiresAt === "number" ? { expiresAt: request.expiresAt } : {}) }, resolution: detail.resolution };
}

/** A `try`'s `catch`: which errors it takes, the variable it names the error by, and its steps. */
type CatchSpec = { errors?: { with?: Record<string, unknown> }; as?: string; when?: string; exceptWhen?: string; do?: FlowTasks };

type Flow = { kind: "next" } | { kind: "exit" } | { kind: "end" } | { kind: "goto"; target: string };

const entryOf = (entry: Record<string, FlowTask>): [string, FlowTask] => { const [name] = Object.keys(entry); return [name, entry[name]]; };

export interface RunnerOptions {
  authorization?: Pick<Authorization, "check">;
  documents?: Pick<Documents, "find">;
  repository: AutomationRepository;
  events: Events;
  tasks: Tasks;
  registry: CapabilityRegistry;
  audit?: AuditRepository;
  blocked(workspace: string): Promise<readonly string[]>;
  limits(workspace: string): Promise<Limits & { runsPerDay: number; pauseAfterFailedRuns: number; pauseAfterFailingDays: number }>;
  /** Recheck the selected Chat and its message as the account that enabled the flow. */
  goals?: Pick<AddressedGoals, "read">;
  acceptsChat?(context: ExecutionContext, definition: FlowDocument, event: EventEnvelope): Promise<boolean>;
  /** The steps the engine runs itself, by their capability's id. */
  steps?: Readonly<Record<string, EngineStep>>;
  /**
   * Where a request a step waits for stands (AP3): a step a rule asks first about waits for the confirmation its
   * call was refused with, and the run goes on when it is decided. Without it such a step fails with the refusal.
   */
  requests?: { standing(id: string): Promise<{ state: string; message?: string } | undefined> };
  now?(): number;
  /** The clock and the zones' rules a wait's days are counted by (F3). Left out: the system's, on `now`. */
  time?: ITimeService;
  /** The longest a step waits, in days: the organization's `automation.waitDays` (F3). */
  waitDays?(workspace: string): Promise<number>;
  /**
   * Whether whom a run runs as may still run it, asked each time its task starts: for an organization's flow, that
   * its service account is still the organization's and on (F3). Answers why not, or nothing.
   */
  standing?(workspace: string, actor: RunActor): Promise<string | undefined>;
  /** Told when a live run ended, for a flow that starts again some time after its last run (`schedule.after`). */
  ended?(run: DocumentRun): Promise<void>;
  /** Cross-system traces & declared drivers repository for W3C trace propagation and Y.5 outside-driver enforcement (BP78). */
  traces?: CrossSystemTracesRepository;
}

export function startRunner(options: RunnerOptions) {
  const { repository, events, tasks, registry } = options;
  const now = options.now ?? Date.now;
  const time = options.time ?? createTimeService({ clock: { now: () => instant(now()) } });
  const DAY_LIMIT = 30;
  const sheets = sheetSubscriptions(registry);
  const folders = folderSubscriptions(options.documents);
  const observation = TRACE_REFS_DRIVERS_EVENTS.externalRefObserved;
  const scopedSource = (type: string) => type === observation || isOfficeSource(type) || isFolderItemEvent(type) || isReactionEvent(type) || Boolean(events.definition(type)?.flowSubjectRead);
  const readableEvent = async (context: ExecutionContext, event: EventEnvelope, scoped = false) => {
    const definition = events.definition(event.type);
    if (event.type === observation) {
      // The subject is a reference, not a connection. Its reader checks both the connection
      // and the linked decision, including on resume after a grant has changed.
      const data = event.data as { id?: string; connectionId?: string; decisionId?: string; recordType?: string; recordId?: string; lastSeenStatus?: string } | undefined;
      if (event.workspace !== context.workspace || event.module !== "automation" || !event.subject || data?.id !== event.subject) return false;
      try {
        const live = await registry.execute(AUTOMATION_EXTERNAL_REF_CAPABILITIES.get, { id: event.subject }, context) as typeof data;
        if (scoped && (live.recordType !== data.recordType || live.recordId !== data.recordId || live.lastSeenStatus !== data.lastSeenStatus)) return false;
        return Boolean(live.connectionId && live.connectionId === data.connectionId && live.decisionId === data.decisionId);
      } catch (error) {
        if (isWorkspaceError(error) && ["not_found", "forbidden", "not_enabled", "unauthenticated"].includes(error.code)) return false;
        throw error;
      }
    }
    if (definition?.flowSubjectRead) {
      if (event.workspace !== context.workspace || event.resourcetype !== definition.resource || !event.subject || !definition.resource || !options.authorization) return false;
      try { await options.authorization.check(context, { workspace: context.workspace, type: definition.resource, id: event.subject }, "read"); }
      catch (error) {
        if (isWorkspaceError(error) && ["not_found", "forbidden", "not_enabled", "unauthenticated"].includes(error.code)) return false;
        throw error;
      }
    }
    if (isReactionEvent(event.type)) return readableReaction(registry, context, event);
    if (isFolderItemEvent(event.type)) return folders.readable(context, event);
    return !isOfficeSource(event.type) || sheets.readable(context, event);
  };

  /** The context a run's work is asked for in: as whom it runs. */
  const runContext = (run: Pick<DocumentRun, "workspace" | "actor" | "correlationId" | "event">, causation?: string, traceparent?: string): ExecutionContext => ({
    workspace: run.workspace, actor: { id: run.actor.id, name: run.actor.name, kind: run.actor.kind === "service" ? "service" : "person" }, scopes: ["read", "write"], channel: "automation",
    requestId: randomUUID(), correlationId: run.correlationId, ...(causation ?? run.event ? { causationId: causation ?? run.event } : {}), ...(traceparent ? { traceparent } : {}),
  });

  /**
   * The context a run's tasks are queued in. An organization's run is the workspace's own work, done for the
   * service account: the queue asks nothing of the account, and the runner asks whether it may still run (`standing`)
   * each time the run starts or goes on, so that a run of an account turned off stops with the reason.
   */
  const taskContext = (run: Pick<DocumentRun, "workspace" | "actor" | "correlationId" | "event">, causation?: string, traceparent?: string): ExecutionContext =>
    run.actor.kind === "service" ? { ...runContext(run, causation, traceparent), actor: SYSTEM_ACTOR } : runContext(run, causation, traceparent);

  // A child task must retain the calling agent and its grant, including while the flow is asleep.
  const waitContext = (run: DocumentRun, context: ExecutionContext) =>
    run.actor.kind === "service" ? taskContext(run, run.id) : { ...context, causationId: run.id };

  const eventOf = (run: DocumentRun) => ({ id: run.id, flow: run.flow, revision: run.revision });

  /** Keep the run and its outbox event before competing for the last queue slot. Admission failure rolls back all three. */
  async function queueIn(store: AutomationRepository, run: DocumentRun, key: string, requester = runContext(run), options: { start?: boolean; like?: string } = {}) {
    const validatedTraceparent = parseTraceparent(requester.traceparent)?.raw;
    const queued: DocumentRun = { ...run, task: randomUUID(), state: "queued" };
    if (options.start) {
      if (!await store.addDocumentRun(queued)) throw new WorkspaceError("conflict", "That run was started already.");
    } else {
      await store.putDocumentRun(queued);
    }
    await events.publish(runContext(run, undefined, validatedTraceparent), flowEvents.queued.type, eventOf(queued), { subject: run.id });
    // An organization's run is the service account's work, whoever of its administrators started or resumed it.
    const as = run.actor.kind === "service" ? taskContext(run, undefined, validatedTraceparent) : requester;
    const task = await tasks.enqueue(
      EXECUTE,
      { run: run.id, ...(validatedTraceparent ? { traceparent: validatedTraceparent } : {}) },
      as,
      { id: queued.task, idempotencyKey: key, priority: run.mode === "test" ? "interactive" : "batch", like: options.like },
    );
    // A retry under the same key can resolve to a task already kept.
    if (task.id !== queued.task) {
      queued.task = task.id;
      await store.putDocumentRun(queued);
    }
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
      // It goes on as its task ran, whoever ended the wait: a run an app started stays the app's, and its next step
      // is asked about as the app's (section 13, item 3 of the agent permissions).
      return queueIn(store, rest, `${latest.id}:wake:${latest.task}`, runContext(rest), { like: latest.task });
    });
  }

  async function start(run: DocumentRun, requester: ExecutionContext) {
    return repository.atomically(run.workspace, async (store) => {
      if (run.mode === "live" && run.actor.kind === "service") {
        const active = await store.documentFlow(run.workspace, run.flow, "share");
        if (run.reviewActivation && (!active?.enabled || active.activeRevision !== run.revision || active.enabledBy?.id !== run.actor.id || active.service?.reviewActivation !== run.reviewActivation))
          throw new WorkspaceError("conflict", "The report delivery changed before the proposal was queued.");
        run = { ...run, reviewActivation: active?.service?.reviewActivation };
      }
      return queueIn(store, run, `${run.id}:start`, requester, { start: true });
    });
  }

  /** The failure count and the end of the run must commit in the same order across workers (FLW-032). */
  async function recordFailure(store: AutomationRepository, run: DocumentRun, limits: Awaited<ReturnType<RunnerOptions["limits"]>>) {
    const flow = await store.documentFlow(run.workspace, run.flow, "update");
    if (!flow) return;
    const context = runContext(run, run.id);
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
  }

  async function end(run: DocumentRun, state: DocumentRun["state"], error?: FlowRunError, wait?: FlowStepWait, awaiting?: FlowStepAwait) {
    const { reason: _reason, ...kept } = run;
    const why = wait?.reason ?? awaiting?.reason ?? (error?.message?.startsWith("paused_schema_drift:") ? "paused_schema_drift" : undefined);
    // A run that waits says what for; schema-drift stops also record paused_schema_drift as their reason.
    const ended: DocumentRun = { ...kept, state, ...(state === "waiting" ? {} : { endedAt: now() }), ...(error ? { error } : {}), ...((state === "waiting" || why === "paused_schema_drift") && why ? { reason: why } : {}) };
    if (!error) delete ended.error;
    // An employee's proposal affects only that delivery. Only failures need the latest pause settings.
    const trackFailures = run.mode === "live" && !run.reportProposer;
    const limits = trackFailures && state === "failed" ? await options.limits(run.workspace) : undefined;
    await repository.atomically(run.workspace, async (store) => {
      await store.putDocumentRun(ended);
      const type = state === "done" ? flowEvents.completed.type : state === "failed" ? flowEvents.failed.type : state === "cancelled" ? flowEvents.cancelled.type : undefined;
      if (type) await events.publish(runContext(run, run.id), type, eventOf(ended), { subject: run.id });
      if (state === "waiting" && wait) await events.publish(runContext(run, run.id), flowEvents.waiting.type, { ...eventOf(ended), for: wait.for, connection: wait.connection }, { subject: run.id });
      // A run that ended waits for no request any more: what its steps waited for is settled with it, since nothing
      // else ends a request's wait but the request's decision, which a run that ended no longer needs.
      if (state === "done" || state === "failed" || state === "cancelled") {
        await store.cancelRequestWaits(run.workspace, run.id, now());
      }
      if (state === "waiting" && awaiting) {
        await events.publish(runContext(run, run.id), durableEvents.awaiting.type, {
          ...eventOf(ended), for: awaiting.for, ...(awaiting.until !== undefined ? { until: awaiting.until } : {}), ...(awaiting.event ? { event: awaiting.event } : {}), ...(awaiting.decision ? { decision: awaiting.decision } : {}),
          ...(awaiting.request ? { request: awaiting.request } : {}),
        }, { subject: run.id });
      }
      if (limits) await recordFailure(store, ended, limits);
      else if (trackFailures && state === "done") {
        const flow = await store.documentFlow(run.workspace, run.flow, "update");
        if (flow?.failing) {
          const { failing: _failing, ...rest } = flow;
          await store.putDocumentFlow(rest);
        }
      }
    });
    if (["done", "failed", "cancelled"].includes(state)) {
      await options.audit?.add({
        id: randomUUID(),
        workspace: ended.workspace,
        at: ended.endedAt ?? now(),
        actor: { id: ended.actor.id, name: ended.actor.name, kind: ended.actor.kind === "service" ? "service" : "person" },
        channel: "automation",
        capability: "automation.flow.execute",
        outcome: state === "done" ? "done" : (error?.code ?? "internal"),
        requestId: ended.id,
        ...(ended.correlationId ? { correlationId: ended.correlationId } : {}),
        ...(ended.task ? { taskId: ended.task } : {}),
        operation: {
          service: "automation",
          resource: { workspace: ended.workspace, type: "automation.flow", id: ended.flow },
          ruleExecution: {
            engine: "automation_flow",
            ruleId: ended.flow,
            trigger: ended.event ? "flow.event" : `flow.${ended.mode}`,
            targetType: "automation.run",
            targetId: ended.id,
            action: "flow_run",
            outcome: state,
          },
        },
      }).catch(() => undefined);
    }
    if (ended.mode === "live" && ["done", "failed", "cancelled"].includes(state)) await options.ended?.(ended);
    return ended;
  }

  /**
   * Keeps what a step waits for, once, with the task that ends it when its time comes (F3, EVT-04). Both are in the
   * database, so a server that stops loses neither; a step read again finds the wait it made.
   */
  async function hold(run: DocumentRun, key: string, context: ExecutionContext, wait: Omit<RunWait, "id" | "workspace" | "run" | "flow" | "step" | "state" | "createdAt">) {
    const made: RunWait = { id: randomUUID(), workspace: run.workspace, run: run.id, flow: run.flow, step: key, state: "pending", createdAt: now(), ...wait };
    const added = await repository.atomically(async (store) => {
      if (!await store.addWait(made)) return false;
      await tasks.enqueue(WAIT_EXPIRE, { run: run.id, step: key }, waitContext(run, context), { idempotencyKey: `${run.id}:${key}:wait`, runAfter: made.until, priority: "batch" });
      return true;
    });
    return added ? made : (await repository.waitOf(run.id, key))!;
  }

  /** Keep the first deadline across retries, including when the step's input depends on the clock. */
  async function timeWait(run: DocumentRun, key: string, context: ExecutionContext, deadline: () => Promise<number> | number) {
    let held = await repository.waitOf(run.id, key);
    if (!held) held = await hold(run, key, context, { kind: "time", until: await deadline() });
    if (held.state === "pending" && now() >= held.until) {
      await repository.settleWait(held.id, "received", now());
      held = (await repository.waitOf(run.id, key))!;
    }
    const { until, createdAt } = held;
    const awaiting: EngineAwait | undefined = held.state !== "pending" ? undefined : {
      for: "time", until, reason: `Waiting until ${new Date(until).toISOString()}.`,
      came: async () => now() >= until || (await repository.waitOf(run.id, key))?.state !== "pending",
    };
    return { until, createdAt, awaiting };
  }

  /** The zone a wait's days are counted in: the flow's schedule's, fixed when it was turned on, or the one its document names; else UTC. */
  async function zoneOf(run: DocumentRun, definition: FlowDocument) {
    const flow = run.mode === "live" ? await repository.documentFlow(run.workspace, run.flow) : undefined;
    const named = (definition.document?.metadata?.schedule as { timeZone?: unknown } | undefined)?.timeZone;
    const zone = flow?.schedule?.timeZone ?? (typeof named === "string" ? named : undefined);
    return zone && time.isZone(zone) ? zone : "UTC";
  }

  tasks.define({
    kind: EXECUTE, queue: "automation", maxAttempts: 5,
    description: "Runs a flow kept as a file, step by step, as whom it runs as; a step already done is not done again.",
    async run(input: { run: string; traceparent?: string }, { context, task, signal }) {
      const kept = await repository.documentRun(context.workspace, input.run);
      if (!kept) return { skipped: "The run is no longer kept." };
      if (kept.state === "done" || kept.state === "cancelled" || kept.state === "suppressed") return { state: kept.state };
      if (kept.mode === "live") {
        const flow = await repository.documentFlow(kept.workspace, kept.flow);
        if ((kept.reviewActivation || (kept.actor.kind === "service" && flow?.service?.reviewActivation)) &&
            (!flow?.enabled || flow.activeRevision !== kept.revision || flow.enabledBy?.id !== kept.actor.id || flow.service?.reviewActivation !== kept.reviewActivation)) {
          return { state: (await end(kept, "cancelled", { code: "forbidden", message: "This organization task activation has changed. Start a new run." })).state };
        }
        if (!flow) return { state: (await end(kept, "cancelled", { code: "not_found", message: "The flow was deleted before the run ended." })).state };
      }
      const revision = await repository.revision(kept.workspace, kept.flow, kept.revision);
      if (!revision) return { state: (await end(kept, "failed", { code: "not_found", message: "The revision this run was started with is no longer kept." })).state };
      const malformed = workflowSchemaError(revision.definition);
      if (malformed) return { state: (await end(kept, "failed", { code: "invalid_input", message: `The saved flow revision is invalid: ${malformed.pointer} ${malformed.message}.` })).state };
      // Whom an organization's flow runs as is asked again each time its run starts or goes on (F3, EVT-04).
      const refused = await options.standing?.(kept.workspace, kept.actor);
      if (refused) {
        return { state: (await end(kept, "failed", { code: "unauthenticated", message: refused, hint: `An administrator can turn ${kept.actor.name} on again in Admin › Security, or turn the flow on as another account; then resume the run.` })).state };
      }
      let run: DocumentRun = { ...kept, state: "running", task: task.id };
      await repository.atomically(run.workspace, async (store) => {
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
      const goalEvent = startsOnGoal(definition) && run.event ? await events.get(run.event) : undefined;
      const legacy = await repository.flow(run.workspace, run.flow);
      const inherited = legacy?.createdAt === run.revision && await repository.isFileBacked(run.workspace, run.flow);
      const workflowInput = run.input ?? (definition.schedule ? [] : {});
      // A manual, webhook, scheduled, or sample input may resemble an event. Only an actual recorded event carries source authority.
      const syntheticRun = Boolean(
        run.event?.startsWith("webhook:")
        || run.event?.startsWith("schedule:")
        || run.event?.startsWith("judgment:"),
      );
      const first = Array.isArray(workflowInput) ? workflowInput[0] as EventEnvelope | undefined : undefined;
      const trigger = goalEvent || (!syntheticRun && run.event && first?.id === run.event && first.workspace === run.workspace ? first : undefined);
      const mentionTarget = trigger?.type === ownMentionReceived ? ownMentionSource(definition)?.target : undefined;
      const occurrence = run.mode === "live" && run.event?.startsWith("schedule:") ? (run.input as { schedule?: { at?: string } } | undefined)?.schedule?.at : undefined;
      const flowStep = { file: run.flow, ...(occurrence && { scheduled: { revision: run.revision, at: occurrence } }), ...(run.reviewActivation && { organizationReviewRun: run.id }), ...(trigger && { event: { type: trigger.type, subject: trigger.subject, ...(mentionTarget && { mentionTarget, personalActivation: run.personalActivation }) } }) };
      const offset = trigger?.type === calendarOccurrenceDue.type ? calendarOffsetOf(definition) : undefined;
      const scoped = definition.document.metadata?.businessScope !== undefined ? definition : undefined;
      const personalEvent = run.mode === "live" && run.event && needsPersonalActivation(definition);
      const scopedSources = trigger && scopedSource(trigger.type) ? [trigger]
        : startsOnAgent(definition) && run.event?.startsWith("judgment:") && Array.isArray(workflowInput)
        ? (workflowInput as EventEnvelope[]).filter(event => scopedSource(event?.type)) : [];
      const state = { context: {} as Record<string, unknown> };
      const declaredDriver = options.traces
        ? await options.traces.findDriverByTarget(run.workspace, "flow", run.flow).catch(() => undefined)
        : undefined;
      // Y.5 (XSY-BP-AT-05): when an outside system drives the process, Open Workspace NEVER schedules retries.
      const outsideDriven = declaredDriver?.driverKind === "outside_system";
      const last = outsideDriven || task.attempts >= task.maxAttempts;
      const inheritedTraceparent = parseTraceparent(input.traceparent)?.raw
        ?? parseTraceparent(context.traceparent)?.raw
        ?? parseTraceparent(trigger?.traceparent)?.raw;
      const runTrace = await resolveOutboundTrace(
        { workspace: run.workspace, correlationId: run.correlationId, traceparent: inheritedTraceparent, requestId: run.id },
        { repository: options.traces, allowRepositoryInheritance: true, flowRunId: run.id, spanSeed: `run:${run.id}` },
      );
      if (inheritedTraceparent && options.traces) {
        const existingRunSpans = await options.traces.listSpans(run.workspace, { flowRunId: run.id, limit: 1 }).catch(() => []);
        if (existingRunSpans.length === 0) {
          await recordCrossSystemSpan(options.traces, events, { ...context, correlationId: run.correlationId, traceparent: runTrace.traceparent }, {
            traceId: runTrace.traceId,
            spanId: runTrace.spanId,
            ...(runTrace.parentSpanId ? { parentSpanId: runTrace.parentSpanId } : {}),
            correlationId: runTrace.correlationId,
            traceparent: runTrace.traceparent,
            direction: "internal",
            channel: "flow",
            operationName: `flow.run.started:${run.flow}`,
            flowRunId: run.id,
            status: "ok",
            startedAt: run.at,
            endedAt: now(),
            durationMs: Math.max(0, now() - run.at),
            sourceResourceType: "automation.flow",
            sourceResourceId: run.flow,
            metadata: { flow: run.flow },
            emitEvent: false,
          }).catch(() => undefined);
        }
      }
      /** Failures a `catch` took, by the key of the step that failed: read again, the step fails there again without being called. */
      const caughtAt = new Map<string, FlowRunError>();
      const waitDays = (await options.waitDays?.(run.workspace)) ?? DAY_LIMIT;
      const zone = await zoneOf(run, definition);

      // Derive calendar bounds once per run attempt from the planned instant, even on late delivery or resume.
      // Keep the saved input unchanged. A test run has no occurrence and uses its own start time.
      let expressionInput = workflowInput;
      if (definition.schedule && ("cron" in definition.schedule || "every" in definition.schedule || "after" in definition.schedule)) {
        const input = workflowInput as { schedule?: { timeZone?: string } };
        const plannedZone = occurrence && input.schedule?.timeZone;
        const localZone = plannedZone && time.isZone(plannedZone) ? plannedZone : zone;
        const today = dateOf(time.toLocal(occurrence ?? instant(run.at), localZone));
        expressionInput = { ...input, schedule: { ...input.schedule,
          yesterday: time.dayBounds(addDays(today, -1), localZone), today: time.dayBounds(today, localZone),
          tomorrow: time.dayBounds(addDays(today, 1), localZone),
        } };
      }
      const scopeOf = (variables: Record<string, unknown>, input: unknown): Scope => ({
        input,
        variables: {
          context: state.context, input,
          workflow: { id: run.id, input: expressionInput, definition: { document: definition.document }, startedAt: { epoch: { ms: run.at } } },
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
      // A set only computes values from the run. A restart can recompute an uncommitted group.
      // Persist it before any other kind of step, before leaving a list and on errors.
      const assignments: StepRecord[] = [];
      async function flushAssignments() {
        if (assignments.length) await repository.putSteps(assignments.splice(0));
      }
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
        try { return await walkList(list, at, variables, iteration); }
        finally { await flushAssignments(); }
      }

      async function walkList(list: FlowTasks, at: string, variables: Record<string, unknown>, iteration: number[]): Promise<"next" | "end"> {
        let index = 0;
        let jumps = 0;
        while (index < list.length) {
          if (signal.aborted) throw new WorkspaceError("unavailable", "The run was asked to stop.");
          if (startsOnGoal(definition)) {
            const source = run.input as { goal: string } | undefined;
            const receipt = goalEvent?.data as OrganizationGoalReceipt | undefined;
            if (!source?.goal || !receipt || goalEvent?.type !== organizationGoalAddressed || goalEvent.workspace !== run.workspace ||
                await options.goals?.read(runContext(run), run.flow, run.revision, receipt) !== source.goal)
              throw new Stop("failed", fail("forbidden", "The original goal or its approved space agent is no longer available."));
          }
          if (personalEvent || offset || (trigger && (trigger.type === observation || isSheetRangeEvent(trigger.type) || isFolderItemEvent(trigger.type) || isReactionEvent(trigger.type)))) {
            const active = await repository.documentFlow(run.workspace, run.flow);
            if (!stillPersonal(active, run)) {
              throw new Stop("failed", fail("precondition_failed", "The personal flow is no longer enabled for this event."));
            }
          }
          for (const source of scopedSources) {
            if (!await readableEvent(runContext(run), source, Boolean(scoped))) throw new Stop("failed", fail("forbidden", "The source item is no longer available to this flow."));
          }
          if (offset && trigger) {
            const data = trigger.data as { event: string; recurrenceId: string; at: string };
            if (!await currentDeadline(registry, runContext(run), offset, { ...data, at: Date.parse(data.at) }))
              throw new Stop("failed", fail("forbidden", "The meeting was moved, cancelled or is no longer available to this flow."));
          }
          if (trigger && (trigger.type === ownMentionReceived || chatStarter(definition)?.channelPair) &&
              !await options.acceptsChat?.(runContext(run), definition, trigger))
            throw new Stop("failed", fail("forbidden", "This linked chat source is no longer available to the flow."));
          const [name, task] = entryOf(list[index]);
          if (assignments.length && (!("set" in task) || task.if !== undefined)) await flushAssignments();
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
        const key = keyOf(pointer, iteration);
        const replayed = caughtAt.get(key);
        if (replayed) { const again = new Stop("failed", replayed); again.key = key; throw again; }
        try { return await kind(name, task, pointer, variables, iteration); } catch (problem) {
          // The innermost step that failed is named, so that a catch around it knows where.
          if (problem instanceof Stop && problem.state === "failed" && problem.key === undefined) problem.key = key;
          throw problem;
        }
      }

      async function kind(name: string, task: FlowTask, pointer: string, variables: Record<string, unknown>, iteration: number[]): Promise<Flow> {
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
          const step: StepRecord = { ...fresh(key, pointer, name, iteration), state: "done", attempt: 1, startedAt: now(), durationMs: 0, output: value };
          recorded.set(key, step);
          assignments.push(step);
          if (assignments.length >= 16) await flushAssignments();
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
        if ("wait" in task) return waitFor(name, task as FlowTask & { wait: unknown }, pointer, key, iteration);
        if ("listen" in task) return listenFor(name, task as FlowTask & { listen: { to: { one: { with: Record<string, unknown> } } } }, pointer, key, variables, iteration);
        if ("try" in task) return attempt(name, task as FlowTask & { try: FlowTasks; catch: CatchSpec }, pointer, key, variables, iteration);
        throw new Stop("failed", fail("unsupported", `${name} is a kind of step this workspace does not run yet.`));
      }

      /** Records a step as waiting and stops the run until what it waits for comes. */
      async function waiting(name: string, pointer: string, key: string, iteration: number[], awaiting: EngineAwait, started?: number): Promise<never> {
        const { came: _came, ...kept } = awaiting;
        const { wait: _wait, caught: _caught, ...base } = fresh(key, pointer, name, iteration);
        await record({ ...base, state: "waiting", attempt: Math.max(1, base.attempt), startedAt: started ?? base.startedAt ?? now(), awaiting: kept });
        throw new Stop("waiting", undefined, undefined, awaiting);
      }
      const done = async (name: string, pointer: string, key: string, iteration: number[], output: unknown) => {
        const { awaiting: _awaiting, ...base } = fresh(key, pointer, name, iteration);
        const startedAt = base.startedAt ?? now();
        await record({ ...base, state: "done", attempt: Math.max(1, base.attempt), startedAt, durationMs: now() - startedAt, output: output === undefined ? null : JSON.parse(JSON.stringify(output)) });
      };
      const tooLong = (name: string, ms: number) => ms > waitDays * DAY
        ? new Stop("failed", fail("precondition_failed", `${name} would wait longer than ${waitDays} days, the longest your organization lets a run wait.`)) : undefined;

      /** A wait for a length of time (F3): its days on the wall clock of the flow's zone, the rest as exact time (GLB-032). */
      async function waitFor(name: string, task: FlowTask & { wait: unknown }, pointer: string, key: string, iteration: number[]): Promise<Flow> {
        const known = recorded.get(key);
        if (known?.state === "done") return { kind: "next" };
        const { until, createdAt, awaiting } = await timeWait(run, key, context, () => {
          const parts = durationParts(task.wait);
          if (!parts) throw new Stop("failed", fail("invalid_input", `${name} does not say how long to wait: give an ISO 8601 duration such as PT1H, or days, hours, minutes and seconds.`));
          const from = now();
          const until = addDuration(time, from, parts, zone);
          const refused = tooLong(name, until - from);
          if (refused) throw refused;
          return until;
        });
        if (awaiting) return waiting(name, pointer, key, iteration, awaiting, createdAt);
        await done(name, pointer, key, iteration, { until });
        return { kind: "next" };
      }

      /**
       * A wait for one event (F3; decision 0036, item 2), of a type a module declares, filtered as a starter is. Its
       * output is the list of events it took, as the DSL's `listen` gives. When its `timeout` runs out, or the
       * organization's longest wait, it fails with the DSL's timeout error, which a `catch` around it takes.
       */
      async function listenFor(name: string, task: FlowTask & { listen: { to: { one: { with: Record<string, unknown> } } } }, pointer: string, key: string, variables: Record<string, unknown>, iteration: number[]): Promise<Flow> {
        const known = recorded.get(key);
        if (known?.state === "done") {
          const event = Array.isArray(known.output) ? known.output[0] as EventEnvelope | undefined : undefined;
          if (event && !await readableEvent(runContext(run), event)) throw new Stop("failed", fail("forbidden", "The source item is no longer available."));
          exported(task, known.output, variables);
          return { kind: "next" };
        }
        let held = await repository.waitOf(run.id, key);
        const filter = task.listen?.to?.one?.with ?? {};
        const type = typeof filter.type === "string" ? filter.type : undefined;
        if (!held) {
          if (!type) throw new Stop("failed", fail("invalid_input", `${name} does not say which event it waits for.`));
          const after = task.timeout?.after === undefined ? undefined : durationParts(task.timeout.after);
          if (task.timeout?.after !== undefined && !after) throw new Stop("failed", fail("invalid_input", `${name}'s timeout is not a length of time.`));
          const from = now();
          const until = after ? addDuration(time, from, after, zone) : from + waitDays * DAY;
          const refused = tooLong(name, until - from);
          if (refused) throw refused;
          const { type: _type, ...rest } = filter;
          held = await hold(run, key, context, { kind: "event", until, eventType: type, ...(Object.keys(rest).length ? { filter: rest } : {}) });
        }
        if (held.state === "pending" && now() >= held.until) {
          await repository.settleWait(held.id, "expired", now());
          held = (await repository.waitOf(run.id, key))!;
        }
        if (held.state === "received") {
          if (!await readableEvent(runContext(run), held.body as EventEnvelope)) throw new Stop("failed", fail("forbidden", "The source item is no longer available."));
          const output = [held.body];
          await done(name, pointer, key, iteration, output);
          exported(task, output, variables);
          return { kind: "next" };
        }
        if (held.state !== "pending") {
          const error = fail("unavailable", `${name} waited until ${new Date(held.until).toISOString()} for ${held.eventType}, and none came.`, undefined,
            "Add a path for when nothing comes (put the step in a try with a catch), or resume the run to wait again.");
          const { awaiting: _awaiting, ...base } = fresh(key, pointer, name, iteration);
          await record({ ...base, state: "failed", attempt: Math.max(1, base.attempt), startedAt: base.startedAt ?? held.createdAt, error });
          const stop = new Stop("failed", error);
          stop.timeout = true;
          throw stop;
        }
        const until = held.until;
        return waiting(name, pointer, key, iteration, { for: "event", event: held.eventType, until, reason: `Waiting for ${held.eventType}.`,
          came: async () => (await repository.waitOf(run.id, key))?.state !== "pending" }, held.createdAt);
      }

      /**
       * A failure path (F3; decision 0036, item 2): the steps of `try` run; when one fails for good, a `catch` whose
       * filter takes the error runs its own steps with the error as a variable, and the run goes on after the block.
       * What was caught is recorded on the block, with the step that failed, so that the run read again takes the same
       * path: the failed step fails there again, from its record, and is not called again.
       */
      async function attempt(name: string, task: FlowTask & { try: FlowTasks; catch: CatchSpec }, pointer: string, key: string, variables: Record<string, unknown>, iteration: number[]): Promise<Flow> {
        const known = recorded.get(key);
        if (known?.caught) caughtAt.set(known.caught.key, known.caught.error);
        try {
          const ended = await sequence(task.try ?? [], `${pointer}/try`, variables, iteration);
          if (known?.state !== "done") await record({ ...fresh(key, pointer, name, iteration), state: "done", attempt: 1, startedAt: known?.startedAt ?? now(), path: "try" });
          return ended === "end" ? { kind: "end" } : { kind: "next" };
        } catch (problem) {
          if (!(problem instanceof Stop) || problem.state !== "failed" || !problem.error) throw problem;
          const spec = task.catch ?? {};
          const as = spec.as ?? "error";
          const error: FlowCaughtError = { ...dslError(problem.error.code, problem.timeout), title: problem.error.message, ...(problem.error.detail ? { detail: problem.error.detail } : {}),
            code: problem.error.code, ...(problem.error.hint ? { hint: problem.error.hint } : {}) };
          const wanted = spec.errors?.with ?? {};
          const matches = Object.entries(wanted).every(([field, value]) => (error as unknown as Record<string, unknown>)[field] === value)
            && (spec.when === undefined || condition(spec.when, { ...variables, [as]: error }, `${pointer}/catch/when`))
            && (spec.exceptWhen === undefined || !condition(spec.exceptWhen, { ...variables, [as]: error }, `${pointer}/catch/exceptWhen`));
          if (!matches) throw problem;
          if (!known?.caught) {
            await record({ ...fresh(key, pointer, name, iteration), state: "done", attempt: 1, startedAt: known?.startedAt ?? now(), path: "catch", output: error,
              caught: { key: problem.key ?? key, error: problem.error } });
          }
          const ended = await sequence(spec.do ?? [], `${pointer}/catch/do`, { ...variables, [as]: error }, iteration);
          return ended === "end" ? { kind: "end" } : { kind: "next" };
        }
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
        if (scoped && definition.effect !== "none" && !await currentRisk(registry, runContext(run), scoped).catch(() => false)) {
          throw new Stop("failed", fail("precondition_failed", "The risk could no longer be confirmed before the action."));
        }
        if (parsed.id.startsWith("automation.ai.") && ++ai > limits.aiSteps) throw new Stop("failed", fail("precondition_failed", `The run reached ${limits.aiSteps} AI steps, the most your organization allows in one run.`));
        let input: unknown;
        try {
          const event = Array.isArray(workflowInput) ? workflowInput[0] as EventEnvelope | undefined : undefined;
          // W7's placeholders read the event that started the run, as they always did.
          input = inherited ? (event ? filled(task.with ?? {}, event) : task.with ?? {}) : stepInput(task.with ?? {}, event, scopeOf(variables, null));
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
        const waited = known?.state === "waiting" && (known.wait !== undefined || known.awaiting !== undefined);
        const started = waited && known.startedAt !== undefined ? known.startedAt : now();
        const attempt = waited ? Math.max(1, known.attempt) : (known?.attempt ?? 0) + 1;
        const { wait: _wait, awaiting: _awaiting, ...base } = fresh(key, pointer, name, iteration);
        await record({ ...base, state: "running", attempt, startedAt: started, input, ...(preview ? { preview: true as const } : {}) });
        try {
          if ((await options.blocked(run.workspace)).includes(definition.module)) throw new WorkspaceError("forbidden", `The organization keeps ${definition.module} from flows.`);
          // An organization's steps are asked as its service account, with a guest's standing (decision 0056).
          const acting: ExecutionContext = run.actor.kind === "service" ? { ...runContext(run), role: "guest" } : context;
          const step: ExecutionContext = { ...acting, channel: "automation", flowStep, correlationId: run.correlationId, traceparent: runTrace.traceparent, causationId: run.event ?? run.id };
          // A run a person's own agent started was decided when it started, by the agent's rule on running the flow
          // (WSA-011, section 13 of the agent permissions, item 3); its steps are the flow's, as in a run the person
          // started, and are not asked about one by one: the rule that asks first has its answer in that decision,
          // while a rule that forbids still forbids. The run keeps who started it, the agent on its actor.
          const asked: ExecutionContext = acting.actor.agent && !acting.delegation ? askedInPerson(step, fingerprintOf(parsed.id, input)) : step;
          const engine = options.steps?.[parsed.id];
          // The step's own key: what a rule asks first about it is confirmed for this step of this run, and runs once.
          const once: ExecutionContext = { ...asked, idempotencyKey: `${run.id}:${key}` };
          let output: unknown;
          if (engine) {
            // The pipeline is asked whether the call may be made as it is now, making the request a rule that asks
            // first makes and claiming an approved confirmation before the act (AGP-031); the engine then makes it. A
            // step that goes on from its engine's own wait, an approval or a callback, claimed its act before it
            // waited: it is checked again as it is now, and not asked about a second time.
            if (known?.state === "waiting" && known.wait !== undefined) {
              const { refusal } = await registry.check(parsed.id, input, once);
              if (refusal) throw new WorkspaceError(refusal.code, refusal.message, refusal);
            } else await registry.claim(parsed.id, input, once);
            const result = await engine({ run, key, pointer, name, task, input, definition: flowDocument, context: asked, signal });
            if ("waiting" in result) {
              const { came: _came, ...wait } = result.waiting;
              // Not the wait of a test run for its person's confirmation, which was given before the step ran.
              const { confirm: _confirm, ...unconfirmed } = base;
              await record({ ...unconfirmed, state: "waiting", attempt, startedAt: started, input, wait });
              throw new Stop("waiting", undefined, result.waiting);
            }
            if ("awaiting" in result) {
              const { came: _came, ...awaiting } = result.awaiting;
              const { confirm: _confirm, ...unconfirmed } = base;
              await record({ ...unconfirmed, state: "waiting", attempt, startedAt: started, input, awaiting });
              throw new Stop("waiting", undefined, undefined, result.awaiting);
            }
            output = result.output;
          } else {
            const organizationAction = run.actor.kind === "service" && organizationActions.has(parsed.id);
            if (organizationAction && !run.reviewActivation && (await repository.documentFlow(run.workspace, run.flow))?.service?.reviewActivation)
              throw new WorkspaceError("forbidden", "This service task now requires organization review. Start a new run.");
            const consequential = run.reviewActivation && organizationAction;
            const authorized = consequential ? askFirst(once, organizationTaskReviewReason) : once;
            output = await registry.execute(parsed.id, input, { ...authorized, ...(preview ? { preview: true as const } : {}) });
          }
          const finishedAt = now();
          await record({ ...base, state: "done", attempt, startedAt: started, durationMs: finishedAt - started, input, output: output === undefined ? null : JSON.parse(JSON.stringify(output)), ...(preview ? { preview: true as const } : {}) });
          // Record a correlated flow step span for steps that do not already emit their own outbound connection span.
          if (
            options.traces
            && parsed.id !== "automation.connection.call"
            && parsed.id !== "automation.connection.wait"
            && parsed.id !== "automation.connection.read"
            && parsed.id !== "automation.connection.write"
            && parsed.id !== "automation.agent.send"
          ) {
            const stepStageClass: StageTimeClass = parsed.id.startsWith("automation.ai.")
              ? "model_processing"
              : parsed.id === "automation.decision.ask" || parsed.id === "automation.approval.run"
                ? "waiting_for_approval"
                : waited
                  ? "waiting_for_person"
                  : "queued";
            const stepTrace = await resolveOutboundTrace(step, {
              repository: options.traces,
              allowRepositoryInheritance: true,
              flowRunId: run.id,
              spanSeed: `step:${run.id}:${key}:${finishedAt}`,
            });
            await recordCrossSystemSpan(options.traces, events, step, {
              traceId: stepTrace.traceId,
              spanId: stepTrace.spanId,
              ...(stepTrace.parentSpanId ? { parentSpanId: stepTrace.parentSpanId } : {}),
              correlationId: stepTrace.correlationId,
              traceparent: stepTrace.traceparent,
              direction: "internal",
              channel: "flow",
              operationName: `${parsed.id}:${name}`,
              flowRunId: run.id,
              stageTimeClass: stepStageClass,
              status: "ok",
              startedAt: started,
              endedAt: finishedAt,
              durationMs: Math.max(0, finishedAt - started),
              sourceResourceType: "automation.flow",
              sourceResourceId: run.flow,
              metadata: { flow: run.flow, stepKey: key, capability: parsed.id },
            }).catch(() => undefined);
          }
          exported(task, output, variables);
          return { kind: "next" };
        } catch (problem) {
          if (problem instanceof Stop) throw problem;
          // A rule asks first about this step's act (decision 0042, AGP-031): the step and the run wait for the
          // request its call was refused with, and go on when it is decided (requests-agent-permissions, section 13,
          // item 3). Approved, the same call under the step's key runs once; otherwise it is refused for that reason.
          const asked = !preview ? confirmationOf(problem) : undefined;
          if (asked && options.requests) {
            const { request, resolution } = asked;
            const awaiting: FlowStepAwait = {
              for: "request", request: request.id, link: request.link, ...(request.expiresAt !== undefined ? { until: request.expiresAt } : {}),
              reason: `Waiting for ${resolution === "ask_admin" ? "an administrator" : resolution === "ask_resource_owner" ? "the assigned reviewer" : run.actor.name} to approve ${name} (request ${request.id}).`,
            };
            await record({ ...base, state: "waiting", attempt, startedAt: started, input, awaiting });
            // Kept by the request it waits for, so that its decision finds the run without looking through others.
            await repository.addWait({
              id: randomUUID(), workspace: run.workspace, run: run.id, flow: run.flow, step: `${key}${REQUEST_WAIT}${request.id}`, kind: "request", state: "pending",
              createdAt: now(), until: request.expiresAt ?? now() + waitDays * DAY, eventType: request.id, actor: run.actor,
            });
            const stop = new Stop("waiting", undefined, undefined, awaiting);
            stop.refusal = problem as WorkspaceError;
            throw stop;
          }
          if (problem instanceof RetryLater && !last) {
            await record({ ...fresh(key, pointer, name, iteration), state: "retrying", attempt, startedAt: started, input, error: fail("unavailable", problem.message) });
            throw problem;
          }
          const code: ErrorCode = isWorkspaceError(problem) ? problem.code : problem instanceof RetryLater ? "unavailable" : "internal";
          const message = problem instanceof Error ? problem.message : String(problem);
          // A refusal that says what to do next is believed: it knows more than the code does (AGF-019).
          const guidance = isWorkspaceError(problem) ? problem.toBody() : undefined;
          // Only keep public skill diagnostics. Other details may contain private provider data.
          const detail = guidance?.detail;
          const error = fail(code, message, detail === "skill_off" || detail === "skills_unavailable" ? detail : undefined, guidance?.hint);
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
        if (scoped) {
          if ((await options.blocked(run.workspace)).includes("knowledge") ||
            !await businessScopeValid(registry, runContext(run), definition).catch(() => false)) {
            throw new Stop("failed", fail("precondition_failed", "The business scope or its access has changed."));
          }
        }
        await sequence(definition.do, "/do", {}, []);
      } catch (problem) {
        if (problem instanceof Stop) {
          run = await end(run, problem.state, problem.error, problem.wait, problem.awaiting);
          // The task waits for the request with the run, and the request service wakes it once it is decided.
          if (problem.refusal) throw problem.refusal;
          // What the step waits for may have come while the run was being kept as waiting: then it goes on now.
          if (problem.state === "waiting" && (await problem.wait?.came?.() || await problem.awaiting?.came?.())) await wake(run.workspace, run.id);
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
  async function starting(event: EventEnvelope, migratedOnly = false, ruleFlow?: string) {
    if (event.type === calendarOccurrenceDue.type) return;
    // The ordered Chat cursor alone offers a converted rule's event to its specific, persisted Flow.
    if (event.type === chatPlatformEvents.mention.type) return;
    if (event.type === "chat.forwardrule.message" && (!ruleFlow || (event.data as { flow?: string }).flow !== ruleFlow)) return;
    if ((await options.blocked(event.workspace)).includes(event.type.split(".")[0])) return;
    let position: string | undefined;
    const candidates = ruleFlow ? [await repository.documentFlow(event.workspace, ruleFlow)] : await repository.startingDocuments(event.workspace, event.type);
    for (const flow of candidates) {
      if (!flow?.enabled) continue;
      if (flow.activeRevision === undefined || !flow.enabledBy) continue;
      const migrated = await repository.isFileBacked(flow.workspace, flow.id);
      if (migratedOnly && !migrated) continue;
      const revision = await repository.revision(flow.workspace, flow.id, flow.activeRevision);
      const filter = (revision?.definition.schedule as { on?: { one?: { with?: Record<string, unknown> } } } | undefined)?.on?.one?.with;
      if (!revision || !filter || !matchesFilter(filter, event)) continue;
      const personal = needsPersonalActivation(revision.definition);
      const sheet = sheetWatch(revision.definition);
      const afterActivation = personal || event.type === observation || Boolean(sheet) || isFolderItemEvent(event.type) || isReactionEvent(event.type) || events.definition(event.type)?.flowSubjectRead;
      if (personal) {
        if (event.actorkind !== "person" || (flow.enabledBy.kind ?? "person") !== "person"
          || flow.enabledBy.id !== event.actorid || !flow.personalActivation) continue;
      }
      if (afterActivation) {
        if (!flow.personalActivation) continue;
        position ??= await events.position(event.workspace, event.id);
        if (!position || BigInt(position) <= BigInt(flow.personalActivation)) continue;
      }
      // A flow on a table is started by its watch, which reads the record as its runner (F4; tables.ts), never by the event alone.
      if (startsOnTable(revision.definition)) continue;
      // A flow on its agent's judgment is started by its watch once the agent decides (WA4; judgment.ts).
      if (startsOnAgent(revision.definition)) continue;
      if (scopedSource(event.type)) {
        if (sheet && !matchesSheet(sheet, event.data as SheetChange)) continue;
        const reader = runContext({ workspace: flow.workspace, actor: flow.enabledBy, correlationId: event.correlationid, event: event.id });
        const scoped = revision.definition.document.metadata?.businessScope !== undefined;
        if (!await readableEvent(reader, event, scoped)) continue;
        if (scoped && ((await options.blocked(event.workspace)).includes("knowledge") ||
          !await businessScopeValid(registry, reader, revision.definition).catch(() => false))) continue;
      }
      if (event.type === "chat.message.created" || event.type === "chat.forwardrule.message" || event.type === ownMentionReceived) {
        if (flow.enabledBy.kind === "service" && (!options.standing || await options.standing(flow.workspace, flow.enabledBy))) continue;
        const reader = runContext({ workspace: flow.workspace, actor: flow.enabledBy, correlationId: event.correlationid, event: event.id });
        if (!await options.acceptsChat?.(reader, revision.definition, event)) continue;
        if (flow.enabledBy.kind === "service" && await options.standing?.(flow.workspace, flow.enabledBy)) continue;
      }
      let addressed: { goal: string; receipt: OrganizationGoalReceipt } | undefined;
      if (event.type === organizationGoalAddressed) {
        const receipt = event.data as OrganizationGoalReceipt;
        if (!receipt || event.module !== "chat" || event.actorkind !== "person" || event.actorid !== receipt.author || event.subject !== receipt.conversation) continue;
        const reader = runContext({ workspace: flow.workspace, actor: flow.enabledBy, correlationId: event.correlationid, event: event.id });
        const goal = await options.goals?.read(reader, flow.id, flow.activeRevision, receipt);
        if (!goal) continue;
        addressed = { goal, receipt };
      }
      const limits = await options.limits(flow.workspace);
      const at = now();
      // These private starters describe a specific business occurrence. Republished envelopes can have a
      // different ID while still referring to the same meeting or minutes revision.
      const data = event.data as { event?: string; summary?: string; revision?: number };
      const occurrence = personal && (event.type === "calendar.event.created" && data.event ? [data.event]
        : (event.type === "minutes.summary.ready" || event.type === "minutes.actions.available") && data.summary && Number.isSafeInteger(data.revision) ? [data.summary, data.revision] : undefined);
      const runId = addressed ? goalRunId(flow.workspace, flow.id, flow.enabledBy.id, addressed.receipt) : occurrence
        ? createHash("sha256").update(JSON.stringify([flow.workspace, flow.id, flow.enabledBy.id, event.type, ...occurrence])).digest("hex")
        : sheet ? createHash("sha256").update(JSON.stringify([flow.workspace, flow.id, sheet.file, sheet.sheet, event.type, (event.data as SheetChange).revision])).digest("hex")
        : ruleFlow ? event.id : randomUUID();
      const run: DocumentRun = {
        id: runId, flow: flow.id, workspace: flow.workspace, revision: flow.activeRevision, mode: "live", state: "queued", at, event: event.id,
        ...(afterActivation && { personalActivation: flow.personalActivation }), ...(flow.service?.reviewActivation && { reviewActivation: flow.service.reviewActivation }),
        correlationId: event.correlationid, actor: flow.enabledBy, input: addressed ? { goal: addressed.goal } : [event],
      };
      await repository.atomically(async (store) => {
        const active = await store.documentFlow(flow.workspace, flow.id, "share");
        if (!active?.enabled || active.activeRevision !== run.revision || !active.enabledBy ||
            active.enabledBy.id !== run.actor.id || (active.enabledBy.kind ?? "person") !== (run.actor.kind ?? "person")) return;
        if (afterActivation && !stillPersonal(active, run)) return;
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
          const { task } = await queueIn(store, run, `${flow.id}:${event.id}`, runContext(run, event.id, event.traceparent));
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
  async function scheduled(store: AutomationRepository, flow: DocumentFlow, planned: { occurrence: string; at: string; timeZone: string; name?: string }, runsPerDay: number, suppress?: "expired") {
    if (flow.activeRevision === undefined || !flow.enabledBy) return "off" as const;
    const at = now();
    const run: DocumentRun = {
      id: randomUUID(), flow: flow.id, workspace: flow.workspace, revision: flow.activeRevision, mode: "live", state: "queued", at, event: `schedule:${planned.name ?? planned.occurrence}`,
      correlationId: randomUUID(), actor: flow.enabledBy, ...(flow.service?.reviewActivation && { reviewActivation: flow.service.reviewActivation }), input: { schedule: { occurrence: planned.occurrence, at: planned.at, timeZone: planned.timeZone } },
    };
    let reason: string | undefined = suppress;
    if (!reason && await store.documentRunsSince(flow.id, at - 60_000) >= PER_MINUTE) reason = "limit";
    else if (!reason && await store.documentRunsSince(flow.id, at - DAY) >= runsPerDay) reason = "day";
    if (reason) return await store.addDocumentRun({ ...run, state: "suppressed", reason }) ? reason as "expired" | "limit" | "day" : "duplicate" as const;
    if (!await store.addDocumentRun(run)) return "duplicate" as const;
    await queueIn(store, run, `${flow.id}:${run.event}`);
    return "started" as const;
  }

  /**
   * Starts one run of a live flow inside a change of the store, by the rules every starter keeps (EVT-06): a run in a
   * chain of work the flow already ran in (`looped`), or over the organization's pace, is kept as suppressed with the
   * reason; a run whose event the flow has a run for already is not added again. Used by the table starter (F4).
   */
  async function begin(store: AutomationRepository, flow: DocumentFlow, run: DocumentRun, looped: boolean, runsPerDay: number) {
    if (flow.service?.reviewActivation) run = { ...run, reviewActivation: flow.service.reviewActivation };
    let reason: "loop" | "limit" | "day" | undefined = looped ? "loop" : undefined;
    if (!reason && await store.documentRunsSince(flow.id, run.at - 60_000) >= PER_MINUTE) reason = "limit";
    else if (!reason && await store.documentRunsSince(flow.id, run.at - DAY) >= runsPerDay) reason = "day";
    if (reason) return await store.addDocumentRun({ ...run, state: "suppressed", reason }) ? reason : "duplicate" as const;
    if (!await store.addDocumentRun(run)) return "duplicate" as const;
    await queueIn(store, run, `${flow.id}:${run.event}`);
    return "started" as const;
  }

  /**
   * Starts one run of a live flow triggered by a verified incoming HTTP webhook (BP52 Step C),
   * honoring the organization's daily run cap and strictly preserving `run.actor` (owner or service account).
   */
  async function startIncomingWebhook(store: AutomationRepository, flow: DocumentFlow, run: DocumentRun, runsPerDay: number, traceparent?: string): Promise<{ state: "started" | "day" | "duplicate"; taskId?: string }> {
    if (flow.service?.reviewActivation && run.actor.kind === "service") {
      run = { ...run, reviewActivation: flow.service.reviewActivation };
    }
    if (await store.documentRunsSince(flow.id, run.at - DAY) >= runsPerDay) {
      return { state: "day" };
    }
    if (!await store.addDocumentRun(run)) {
      return { state: "duplicate" };
    }
    const { task } = await queueIn(store, run, `${flow.id}:${run.event}`, runContext(run, run.event, traceparent));
    return { state: "started", taskId: task.id };
  }

  // A step that waits for a request goes on once it is approved: the request service wakes the run's task, which makes
  // the same call again under the step's key, so that it runs once (AP3, #485). A request that ended otherwise ends
  // the step and its run with the reason, here, since its task ends without running again.
  if (options.requests) events.subscribe({
    name: "automation.requests", types: ["workspace.request.approved", "workspace.request.declined", "workspace.request.lapsed", "workspace.request.cancelled"],
    async handle(event) {
      const id = (event.data as { id?: unknown }).id;
      if (typeof id !== "string") return;
      // The steps that wait for this request, by the request: an approved one only stops waiting, its task goes on.
      for (const wait of await repository.waits(event.workspace, { kind: "request", state: "pending", eventType: id, limit: 50 })) {
        const approved = event.type === "workspace.request.approved";
        if (!await repository.settleWait(wait.id, approved ? "received" : "cancelled", now())) continue;
        if (approved) continue;
        const run = await repository.documentRun(wait.workspace, wait.run);
        const key = wait.step.slice(0, wait.step.lastIndexOf(REQUEST_WAIT));
        const step = run?.state === "waiting" ? (await repository.steps(run.id)).find((each) => each.key === key && each.state === "waiting" && each.awaiting?.request === id) : undefined;
        if (!run || !step) continue;
        const standing = await options.requests?.standing(id).catch(() => undefined);
        const error: FlowRunError = { code: "forbidden", message: standing?.message ?? `Request ${id} was ${(event.data as { state?: string }).state ?? "not approved"}.` };
        const { awaiting: _awaiting, ...rest } = step;
        await repository.putStep({ ...rest, state: "failed", durationMs: now() - (step.startedAt ?? now()), error });
        await end(run, "failed", error);
      }
    },
  });

  return { start, resume, wake, end, starting, scheduled, runContext, taskContext, waitContext, hold, timeWait, begin, startIncomingWebhook, readableEvent };
}

/** Between a step's key and the request it waits for, in the key of that wait: one wait for each request a step asks. */
const REQUEST_WAIT = "#request:";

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
