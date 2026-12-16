import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { announcementReviewStep } from "@open-workspace/automation-contracts/durable";
import { needsPersonalActivation, personalMentionEvent } from "@open-workspace/automation-contracts/chat";
import type { ChatAnnouncements } from "@open-workspace/server-core/chat-posts";
import { reviewedAnnouncement } from "./announcement.ts";
import { randomUUID } from "node:crypto";
import { decisionOperations, decisionSteps, durableEvents, waitUntilStep, type FlowDecision } from "@open-workspace/automation-contracts/durable";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import { administers, type WorkspaceRole } from "@open-workspace/core/organization";
import { WorkspaceError } from "@open-workspace/core/errors";
import { epochMilliseconds, isInstant } from "@open-workspace/intl/time";
import { agentCall } from "@open-workspace/server-core/agents";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { LocalizationResolver } from "@open-workspace/server-core/localization";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { Events } from "@open-workspace/server-core/events";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import type { DecisionSourcePort } from "@open-workspace/server-core/decisions";
import type { AutomationRepository, RunActor, RunWait } from "./repository.ts";
import { matchesFilter, WAIT_EXPIRE, type EngineStep, type EngineStepResult, type startRunner } from "./runner.ts";

/*
 * Durable runs (F3; EVT-04, FLW-030, FLW-032; decision 0034, item 4). The runner keeps each step's state and what a
 * step waits for (`RunWait`); this part ends those waits and wakes the runs:
 *
 *  - a task of the queue for each wait's time (`automation.wait.expire`): a `wait` is over, a `listen` or a decision
 *    gives up. It is kept with the queues, so a server that stops and starts again loses none;
 *  - the events a `listen` waits for, matched as a starter's filter is, after the wait was made;
 *  - the step "Ask for approval" (`automation.decision.ask`), which the engine runs itself because it needs to know its
 *    run and step, and the two capabilities people and programs answer it with, `automation.decision.list` and
 *    `automation.decision.answer`. Only someone the step names answers, once; the first answer decides;
 *  - whom an organization's flow runs as: a service account of the organization (decision 0056, item 7), asked again
 *    each time a run starts or goes on.
 *
 * Ending a wait is one conditional change, so two answers at once, or an answer and the clock, end it once.
 */

export interface DurableOptions {
  requests?: Pick<import("@open-workspace/server-core/requests").Requests, "refreshManagers">;
  owners?: import("./task-owners.ts").TaskOwners;
  repository: AutomationRepository;
  tasks: Tasks;
  events: Events;
  runner: Pick<ReturnType<typeof startRunner>, "wake" | "runContext" | "waitContext" | "readableEvent" | "timeWait">;
  authorizeGoal?(context: ExecutionContext): Promise<void>;
  announcements?: () => ChatAnnouncements | undefined;
  serviceAccounts?: ServiceAccounts;
  notifications?: Notifications;
  localize?: LocalizationResolver;
  decisionSources?: () => DecisionSourcePort | undefined;
  /** The longest a run waits, in days (`automation.waitDays`). */
  waitDays(workspace: string): Promise<number>;
  now(): number;
}

const DAY = 24 * 60 * 60 * 1000;
const base = { version: 1, module: "automation", execution: "inline", openWorld: false } as const;

export function startDurable(options: DurableOptions) {
  const { repository, tasks, events, runner, now } = options;
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });

  /** Ends a wait and wakes its run, unless something else ended it first. */
  async function settle(wait: RunWait, state: "received" | "expired", context: ExecutionContext, body?: unknown, by?: { id: string; name: string; agent?: { id: string; name: string } }) {
    const ended = await repository.atomically(async (store) => {
      if (wait.announcement && state === "received" && by) {
        const route = await options.owners?.forRun(wait.workspace, wait.run, wait.actor!.id, true);
        const approved = body as { version?: number; owner?: string };
        if (!route?.approvers.includes(by.id) || route.version !== approved.version || route.owner !== approved.owner)
          throw new WorkspaceError("conflict", "The organization task reviewer changed. Read the decision again.");
      }
      if (!await store.settleWait(wait.id, state, now(), body, by)) return false;
      if (wait.kind === "decision") {
        const decision = state === "expired" ? "expired" : (body as { approved?: boolean } | undefined)?.approved ? "approved" : "declined";
        await events.publish(context, durableEvents.decisionAnswered.type, { id: wait.id, run: wait.run, flow: wait.flow, decision, ...(by ? { by: by.id } : {}), ...(by?.agent ? { agent: by.agent.id } : {}) }, { subject: wait.id });
      }
      return true;
    });
    if (ended) {
      if (wait.kind === "decision") {
        const approved = Boolean((body as { approved?: boolean } | undefined)?.approved);
        const note = (body as { note?: string } | undefined)?.note;
        await options.decisionSources?.()?.syncResolution(context, {
          sourceKind: "flow_step",
          sourceRef: { workspace: wait.workspace, type: "automation.wait", id: wait.id },
          state: state === "expired" ? "withdrawn" : "decided",
          chosenOptionId: approved ? "Approve" : "Decline",
          decidedBy: by?.id ?? context.actor.id,
          decidedByKind: by?.agent ? "agent" : "person",
          ...(note ? { rationale: note } : {}),
          gradedOutcome: state === "expired" ? "unknown" : "completed_in_business_terms",
        }).catch(() => undefined);
      }
      await runner.wake(wait.workspace, wait.run);
    }
    return ended;
  }

  tasks.define({
    kind: WAIT_EXPIRE, queue: "automation", maxAttempts: 50,
    description: "Ends a flow step's wait when its time comes: a wait for a time is over, a wait for an event or a decision gives up; the run goes on.",
    async run(input: { run: string; step: string }, { context }) {
      const wait = await repository.waitOf(input.run, input.step);
      if (!wait || wait.workspace !== context.workspace) return { skipped: "The wait is no longer kept." };
      if (wait.state === "pending") {
        const left = wait.until - now();
        if (left > 0) throw new RetryLater("The wait's time has not come yet.", left);
        await settle(wait, wait.kind === "time" ? "received" : "expired", context);
      }
      // A wait ended by its own run, which read the time itself, still wakes it: the run may be kept as waiting.
      await runner.wake(wait.workspace, wait.run);
      return { state: (await repository.waitOf(input.run, input.step))?.state ?? "expired" };
    },
  });

  /** The pending waits an event ends: of its type, made before it happened, whose filter takes it. */
  async function pending(workspace: string, type: string) {
    if (personalMentionEvent(type) || type === calendarOccurrenceDue.type) return [];
    return repository.waits(workspace, { kind: "event", state: "pending", eventType: type, limit: 200 });
  }
  function ends(wait: RunWait, event: EventEnvelope) {
    const at = Date.parse(event.time);
    return (!Number.isFinite(at) || at >= wait.createdAt - 1000) && matchesFilter({ type: event.type, ...wait.filter }, event);
  }
  events.subscribe({
    name: "automation.listens", types: ["*"],
    async select(workspace, type, _page, selection) {
      if (selection && repository.eventInterests && !(await selection.read(repository.eventInterests)).waits.has(type)) return () => false;
      if (type.startsWith("automation.")) return () => false;
      const waits = await pending(workspace, type);
      return event => waits.some(wait => ends(wait, event));
    },
    async handle(event) {
      for (const wait of await pending(event.workspace, event.type)) {
        if (!ends(wait, event)) continue;
        const run = await repository.documentRun(wait.workspace, wait.run);
        if (!run || !await runner.readableEvent(runner.runContext(run), event)) continue;
        await settle(wait, "received", runner.runContext(run, event.id), event);
      }
    },
  });

  async function currentReview(wait: RunWait) {
    return wait.announcement && wait.actor?.kind === "service" ? options.owners?.forRun(wait.workspace, wait.run, wait.actor.id) : undefined;
  }
  async function approversOf(wait: RunWait) {
    return wait.announcement ? (await currentReview(wait))?.approvers.map(id => ({ id })) ?? [] : wait.approvers ?? [];
  }

  async function* decisionWaits(workspace: string, state: RunWait["state"], filter: { flow?: string; reviewer?: string }) {
    let before: { at: number; id: string } | undefined;
    for (;;) {
      const batch = await repository.waits(workspace, { kind: "decision", state, ...filter, before, limit: 100 });
      yield* batch;
      if (batch.length < 100) return;
      const last = batch[batch.length - 1];
      before = { at: last.createdAt, id: last.id };
    }
  }

  async function affected(event: EventEnvelope) {
    if (event.type === "automation.flow.taskownerchanged") return event.subject ? [event.subject] : [];
    const member = event.data as { userId?: string; role?: WorkspaceRole };
    if (!member.userId) return [];
    return await options.owners?.affected(event.workspace, member.userId, administers(member.role)) ?? [];
  }
  events.subscribe({
    name: "automation.task-reviewers", types: ["automation.flow.taskownerchanged", "organization.member.changed", "organization.member.joined"],
    wants: async event => (await affected(event)).length > 0,
    async handle(event) {
      for (const flow of await affected(event)) {
        await options.requests?.refreshManagers(event.workspace, "automation.taskowner", flow);
        for await (const wait of decisionWaits(event.workspace, "pending", { flow })) {
          if (!wait.announcement || !wait.actor || wait.until <= now()) continue;
          const review = await currentReview(wait);
          if (!review?.approvers.length) continue;
          const context = runner.runContext({ workspace: wait.workspace, actor: wait.actor, correlationId: event.correlationid }, event.id);
          await options.notifications?.notify(context, { recipients: review.approvers, includeActor: true, app: "automation", category: "decision",
            key: "automation.decision:" + wait.id, title: { id: "automation.notify.announcement" }, link: "/#/flows/activity" });
        }
      }
    },
  });

  /** A decision as the people who may answer it see it. */
  const shown = (wait: RunWait, approvers: FlowDecision["approvers"], name?: string): FlowDecision => {
    const body = wait.body as { approved?: boolean; note?: string } | undefined;
    const state: FlowDecision["state"] = wait.state === "pending" ? "pending" : wait.state === "expired" ? "expired" : wait.state === "cancelled" ? "cancelled" : body?.approved ? "approved" : "declined";
    return {
      id: wait.id, run: wait.run, flow: wait.flow, ...(name !== undefined ? { name } : {}), step: wait.step, message: wait.message ?? "", approvers, ...(wait.requirePerson && { requirePerson: true }),
      asker: { id: wait.actor?.id ?? "", name: wait.actor?.name ?? "" }, state, askedAt: wait.createdAt, until: wait.until,
      ...(wait.settledBy ? { answeredBy: wait.settledBy } : {}), ...(wait.settledAt !== undefined && wait.state === "received" ? { answeredAt: wait.settledAt } : {}),
      ...(body?.note ? { note: body.note } : {}),
    };
  };
  /** Whether a pending decision's run still waits for it: a cancelled or ended run asks nobody any more. */
  const live = async (wait: RunWait) => wait.state !== "pending" || (await repository.documentRun(wait.workspace, wait.run))?.state === "waiting";

  /** The step "Ask for approval": asks once, waits, and answers what was decided (FLW-013). */
  const ask = async ({ run, key, input, context, definition }: Parameters<EngineStep>[0], announcement?: string): Promise<EngineStepResult> => {
    const { message, approvers, requirePerson, timeoutSeconds } = input as { message: string; approvers?: string[]; requirePerson?: boolean; timeoutSeconds?: number };
    let wait = await repository.waitOf(run.id, key);
    if (!wait) {
      const limit = await options.waitDays(run.workspace) * DAY;
      const asked = approvers?.length ? approvers.map((id) => id === run.actor.id ? { id, name: run.actor.name } : { id }) : [{ id: run.actor.id, name: run.actor.name }];
      const made: RunWait = {
        id: randomUUID(), workspace: run.workspace, run: run.id, flow: run.flow, step: key, kind: "decision", state: "pending", createdAt: now(),
        until: now() + Math.min(timeoutSeconds ? timeoutSeconds * 1000 : limit, limit), approvers: asked, message, actor: run.actor, ...(announcement && { announcement }), ...(requirePerson && { requirePerson: true }),
      };
      await repository.atomically(async (store) => {
        if (!await store.addWait(made)) return;
        await tasks.enqueue(WAIT_EXPIRE, { run: run.id, step: key }, runner.waitContext(run, context), { idempotencyKey: `${run.id}:${key}:wait`, runAfter: made.until, priority: "batch" });
        await events.publish(context, durableEvents.decisionRequested.type, { id: made.id, run: run.id, flow: run.flow, approvers: asked.map((entry) => entry.id), ...(requirePerson && { requirePerson: true }), until: made.until }, { subject: made.id });
        const personal = needsPersonalActivation(definition) && asked[0].id === run.actor.id;
        if (announcement || (personal && asked.length === 1)) {
          await options.notifications?.notify(context, { recipients: asked.map(entry => entry.id), includeActor: true, app: "automation", category: "decision",
            key: "automation.decision:" + made.id, title: { id: announcement ? "automation.notify.announcement" : "automation.notify.review" }, link: "/#/flows/activity" });
        }
      });
      wait = (await repository.waitOf(run.id, key))!;
      // Z.2 / BP73: Flow decision step opens a structured decision keyed per wait/step (supports multi-step flows).
      await options.decisionSources?.()?.propose(context, {
        sourceKind: "flow_step",
        sourceModule: "automation",
        sourceRef: { workspace: run.workspace, type: "automation.wait", id: made.id },
        sourcePath: "structured",
        question: message,
        ownerId: run.actor.id,
        deciderIds: asked.map((entry) => entry.id),
        externalSourceKey: `flow_step:${made.id}`,
        fields: { waitId: made.id, flowId: run.flow, runId: run.id, step: key },
      }).catch(() => undefined);
    }
    if (wait.state === "pending" && now() >= wait.until) {
      await repository.settleWait(wait.id, "expired", now());
      wait = (await repository.waitOf(run.id, key))!;
    }
    if (wait.state === "pending") {
      const names = (wait.approvers ?? []).map((entry) => entry.name ?? entry.id).join(", ");
      const id = wait.id;
      return { awaiting: {
        for: "decision", decision: id, until: wait.until, approvers: wait.approvers ?? [], reason: `Waiting for ${names} to approve or decline.`,
        came: async () => (await repository.wait(run.workspace, id))?.state !== "pending",
      } };
    }
    const body = wait.body as { approved?: boolean; note?: string } | undefined;
    if (wait.state === "expired" || wait.state === "cancelled") return { output: { decision: "expired", approved: false, at: wait.settledAt ?? wait.until } };
    return { output: {
      decision: body?.approved ? "approved" : "declined", approved: Boolean(body?.approved), ...(wait.settledBy ? { by: wait.settledBy } : {}),
      ...(body?.note ? { note: body.note } : {}), at: wait.settledAt ?? now(),
    } };
  };

  const stepOnly = {
    http: "Asking for approval is a step of a flow: it waits inside a run. A program makes a flow with this step and runs it (automation.flow.create, automation.flow.run), and answers it with automation.decision.answer.",
    mcp: "Asking for approval is a step of a flow: it waits inside a run. An agent makes a flow with this step and runs it (automation_flow_create, automation_flow_run), and answers it with automation_decision_answer.",
    cli: "Asking for approval is a step of a flow: it waits inside a run. Make a flow with this step and run it (ows automation flow create, run), and answer it with ows automation decision answer.",
  } as const;
  const flowsOnly = { automation: "Not a step of flows: a decision is a person's answer, and a flow does not answer its own." } as const;

  const capabilities: Capability[] = [
    capability({
      ...base, ...waitUntilStep, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, channels: ["automation"],
      acts: [{ act: "read", resource: "automation.run" }],
      leftOut: {
        http: "Create a flow with this step and start the flow through automation.flow.run.",
        cli: "Add the wait to a flow definition and run it with ows automation flow run.",
        mcp: "Add the wait to a flow definition with automation_flow_create and start it with automation_flow_run.",
      },
      description: "Pause the flow until a UTC date and time from its input or an earlier step. A past date continues immediately.",
    }, () => { throw new WorkspaceError("unsupported", "Waiting until a date runs inside a flow."); }),
    capability<Record<string, unknown>>({
      ...base, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] }, channels: ["automation"], leftOut: stepOnly,
      id: decisionSteps.ask.id, input: decisionSteps.ask.input, output: decisionSteps.ask.output,
      acts: [{ act: "notify", resource: "automation.decision", reaches: ["people"] }],
      description: "A flow's step that asks people to approve or decline and waits for the first answer: message says what they decide, approvers names who may answer (whom the run runs as when left out), timeoutSeconds how long to wait. Answers decision approved, declined or expired, with who answered and their note; branch on it with a Check if.",
    }, () => { throw new WorkspaceError("unsupported", "Asking for approval runs as a step of a flow kept as a file.", { hint: "Make a flow with this step with `automation.flow.create` and run it with `automation.flow.run`.", hintCapabilities: ["automation.flow.create", "automation.flow.run"] }); }),
    capability<{ state?: FlowDecision["state"]; limit?: number }>({
      ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, channels: ["http", "mcp", "cli"], leftOut: flowsOnly,
      id: decisionOperations.list.id, input: decisionOperations.list.input, output: decisionOperations.list.output,
      acts: [{ act: "read", resource: "automation.decision" }],
      description: "The decisions flows ask the caller for, newest first: what each asks, which flow and run, who else may answer and until when. Pending ones by default; state approved, declined, expired or cancelled lists those the caller could answer.",
    }, async ({ state = "pending", limit = 50 }, context) => {
      const found: FlowDecision[] = [];
      const stored = state === "pending" ? "pending" : state === "approved" || state === "declined" ? "received" : state;
      for await (const wait of decisionWaits(context.workspace, stored, { reviewer: context.actor.id })) {
        if (wait.announcement && (context.actor.kind !== "person" || agentCall(context))) continue;
        if (wait.state === "pending" && !wait.inbox?.waiting) continue;
        const approvers = await approversOf(wait);
        if (!approvers.some(entry => entry.id === context.actor.id)) continue;
        const decision = shown(wait, approvers, wait.inbox?.name);
        if (decision.state !== state) continue;
        found.push(decision);
        if (found.length >= limit) break;
      }
      return found;
    }),
    capability<{ id: string; approved: boolean; note?: string }>({
      ...base, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] }, channels: ["http", "mcp", "cli"], leftOut: flowsOnly,
      id: decisionOperations.answer.id, input: decisionOperations.answer.input, output: decisionOperations.answer.output,
      acts: [{ act: "respond", resource: "automation.decision", target: "id" }],
      description: "Approves or declines a decision a flow's run waits for, as one of the people it names, with a note. The first answer decides and the run goes on along the path it leads to; a decision answered, expired or whose run no longer waits is refused. A person's Workspace Agent answering for them by their rules is recorded as the agent's for that person.",
    }, async ({ id, approved, note }, context) => {
      const wait = await repository.wait(context.workspace, id);
      const review = wait && await currentReview(wait);
      const authorized = wait?.announcement ? review?.approvers.includes(context.actor.id) : wait?.approvers?.some(entry => entry.id === context.actor.id);
      if (!wait || wait.kind !== "decision" || !authorized) throw new WorkspaceError("not_found", "There is no such decision waiting for you.");
      if (wait.requirePerson && (context.actor.kind !== "person" || agentCall(context))) throw new WorkspaceError("forbidden", "A named person must answer this decision themselves.");
      if (wait.state !== "pending" || !await live(wait)) throw new WorkspaceError("conflict", "This decision was answered already, its time ran out, or its run no longer waits.");
      if (now() >= wait.until) throw new WorkspaceError("conflict", "This decision's time ran out.");
      // A person's Workspace Agent answers for them where their rules let it, and the answer says it was the agent's (WA4).
      const by = { id: context.actor.id, name: context.actor.name, ...(context.actor.agent ? { agent: { id: context.actor.agent.id, name: context.actor.agent.name } } : {}) };
      const body = { approved, ...(review && { version: review.version, owner: review.owner }), ...(note?.trim() ? { note: note.trim() } : {}) };
      if (!await settle(wait, "received", context, body, by)) throw new WorkspaceError("conflict", "Someone answered this decision first.");
      const saved = (await repository.wait(context.workspace, id))!;
      const flow = await repository.documentFlow(saved.workspace, saved.flow);
      return shown(saved, await approversOf(saved), flow?.name);
    }),
  ];

  /** Whether whom a run runs as may still run it: a service account must still be its organization's and on. */
  async function standing(workspace: string, actor: RunActor) {
    if (actor.kind !== "service") return undefined;
    const account = await options.serviceAccounts?.of(actor.id);
    if (!account || account.workspace !== workspace) return `The service account ${actor.name} this organization's flow runs as is no longer there.`;
    if (!account.active) return `The service account ${actor.name} this organization's flow runs as is turned off.`;
    return undefined;
  }

  const announcement = reviewedAnnouncement(() => options.announcements?.(), ask, (run, step) => repository.waitOf(run, step), options.owners, options.localize, options.authorizeGoal);
  const until: EngineStep = async ({ run, key, input, context }) => {
    const held = await runner.timeWait(run, key, context, async () => {
      const at = (input as { at?: unknown })?.at;
      if (!isInstant(at)) throw new WorkspaceError("invalid_input", "Give a UTC date and time ending in Z.");
      const target = epochMilliseconds(at);
      const days = await options.waitDays(run.workspace);
      if (target - now() > days * DAY) throw new WorkspaceError("precondition_failed", `The date exceeds your organization's ${days}-day limit for a wait.`);
      return target;
    });
    return held.awaiting ? { awaiting: held.awaiting } : { output: { until: held.until } };
  };
  return { capabilities: [...capabilities, announcement.capability], steps: { [decisionSteps.ask.id]: ask, [announcementReviewStep]: announcement.engine, [waitUntilStep.id]: until } as Readonly<Record<string, EngineStep>>, standing };
}
