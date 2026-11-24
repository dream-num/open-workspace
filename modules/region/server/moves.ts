import { randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { finished } from "@open-workspace/core/task";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { TaskRun, Tasks } from "@open-workspace/server-core/tasks";
import type { Residency } from "./policy.ts";
import {
  migrationEnded, migrationFreezes, type MigrationFinding, type MigrationRecord, type MigrationState, type Person, type RegionRecord, type RegionRepository,
} from "./repository.ts";
import type { RegionMove, RegionTransport } from "./transport.ts";

/*
 * Moving an organization to another region (GLB-058). It is a process of its own, never the side effect of a
 * setting: changing a language, a format region or a time zone moves nothing, and writing another region into a
 * row moves nothing either. A move is
 *
 *   planned     by the organization's administrators: both sides are checked and the plan is kept to be reviewed;
 *   authorized  by a deployment administrator, who starts the plan at the version that was reviewed;
 *   carried out by a task of the `region` queue, apart from any request: the checks again, the copy while people
 *               keep working, then the cut-over, in which nothing of the organization is stored, processed or sent
 *               while the rest is copied and the target is compared with the source;
 *   switched    in one transaction: the assignment, the move's end, the events and the audit record together;
 *   followed    by the old copies at the source, kept for as long as the plan said and then removed.
 *
 * A failure before the switch leaves the organization where it was, and one in the cut-over takes the cut-over back
 * at once. The task keeps where its copy stands, so a restart goes on from there.
 */

export const REGION_QUEUE = "region";
export const MOVE_TASK = "region.migration.run";
export const OLD_COPIES_TASK = "region.oldcopies.remove";
export const oldCopiesKey = "region.oldCopiesDays";

const DAY = 24 * 60 * 60 * 1000;
/** What a region has to be able to keep before an organization can live there. */
const NEEDED = ["database", "objects"];

export const migrationChanged = {
  type: "region.migration.changed", version: 1, resource: "region.migration",
  description: "A move of the organization to another region was planned, authorized, reached its cut-over, completed, failed or was cancelled. region.migration.get reads it.",
  data: {
    type: "object", additionalProperties: false, required: ["id", "state", "source", "target"],
    properties: { id: { type: "string" }, state: { type: "string", description: "Where the move stands now." }, source: { type: "string" }, target: { type: "string" } },
  },
} satisfies EventDefinition;
export const assignmentChanged = {
  type: "region.assignment.changed", version: 1, resource: "region.assignment",
  description: "The organization belongs to another region: a move completed and its data now lives there.",
  data: {
    type: "object", additionalProperties: false, required: ["region", "previous", "version", "migration"],
    properties: { region: { type: "string" }, previous: { type: "string" }, version: { type: "integer" }, migration: { type: "string", description: "The move that brought it there." } },
  },
} satisfies EventDefinition;

/** The task's attempt is no longer this process's: another goes on with it, and this one touches nothing more. */
class Superseded extends Error {}
/** Someone asked the task itself to stop. */
class Stopped extends Error {}

const person = (context: ExecutionContext): Person => ({ id: context.actor.id, name: context.actor.name });
const blocking = (findings: MigrationFinding[]) => findings.filter((finding) => finding.state === "blocked");

export interface Moves {
  /** Checks a move to `target` and keeps the plan. Refused outright, and recorded, where the policy forbids keeping the data there. */
  plan(context: ExecutionContext, input: { target: string; note?: string }): Promise<MigrationRecord>;
  /** Starts a plan at the version that was reviewed. */
  execute(context: ExecutionContext, input: { id: string; expectedVersion: number }): Promise<MigrationRecord>;
  cancel(context: ExecutionContext, input: { id: string }): Promise<MigrationRecord>;
  get(workspace: string, id: string): Promise<MigrationRecord>;
  list(workspace: string, limit: number): Promise<MigrationRecord[]>;
  /** A move whose task ended without it is ended too, so that nothing stays frozen behind a task that is gone. */
  settle(migration: MigrationRecord): Promise<MigrationRecord>;
}

export function createMoves(options: {
  repository: RegionRepository;
  configuration: ConfigurationService;
  tasks: Tasks;
  events: Events;
  audit?: AuditRepository;
  residency: Residency;
  transport?: RegionTransport;
  /** The deployment's own region, and how it is described when nobody registered it. */
  home: string;
  describe(id: string): Promise<RegionRecord | undefined>;
  now?(): number;
}): Moves {
  const { repository, configuration, tasks, events, audit, residency, transport, home } = options;
  const now = options.now ?? Date.now;
  const refOf = (move: MigrationRecord): RegionMove => ({ id: move.id, workspace: move.workspace, source: move.source, target: move.target });

  /** The record at its next version, with the state it reached written into its trail. */
  function stamped(move: MigrationRecord, change: Partial<MigrationRecord>, entry?: { state: MigrationState; by?: Person; note?: string }): MigrationRecord {
    return {
      ...move, ...change, version: move.version + 1,
      ...(entry ? { state: entry.state, history: [...move.history, { at: now(), state: entry.state, ...(entry.by ? { by: entry.by } : {}), ...(entry.note ? { note: entry.note } : {}) }] } : {}),
    };
  }

  /** Writes a change only while the move is still in one of the states it was made from. Answers the move as it is then. */
  async function advance(move: MigrationRecord, from: MigrationState[], change: Partial<MigrationRecord>, entry?: { state: MigrationState; by?: Person; note?: string },
    with_?: (next: MigrationRecord, store: RegionRepository) => Promise<void>): Promise<{ moved: boolean; move: MigrationRecord }> {
    return repository.atomically(async (store) => {
      const current = await store.migration(move.workspace, move.id);
      if (!current) throw new WorkspaceError("not_found", "The move is no longer there.");
      if (!from.includes(current.state)) return { moved: false, move: current };
      const next = stamped(current, change, entry);
      await store.putMigration(next);
      await with_?.(next, store);
      return { moved: true, move: next };
    });
  }

  async function logged(context: ExecutionContext, move: MigrationRecord, outcome: "done" | ErrorCode) {
    await audit?.add({
      id: randomUUID(), workspace: move.workspace, at: now(), actor: context.actor, channel: context.channel, capability: MOVE_TASK, outcome, requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(move.task ? { taskId: move.task } : {}),
      operation: { service: "region", resource: { workspace: move.workspace, type: "region.migration", id: move.id }, resourceRevision: move.version, ending: move.state },
    }).catch(() => undefined);
  }
  const told = (context: ExecutionContext, move: MigrationRecord) =>
    events.publish(context, migrationChanged.type, { id: move.id, state: move.state, source: move.source, target: move.target }, { subject: move.id });

  /** What stands in the way of moving the organization to `target`, and what there is to move. */
  async function inspect(context: ExecutionContext, target: string, ownTask?: string) {
    const workspace = context.workspace;
    const findings: MigrationFinding[] = [];
    const add = (check: string, state: MigrationFinding["state"], message: string) => { findings.push({ check, state, message }); };
    const assignment = await repository.assignment(workspace);
    const source = assignment?.region ?? home;
    if (source !== home) add("source", "blocked", `This organization's data lives in region ${source}, and this deployment is region ${home}. A move is asked of the deployment that holds the data.`);
    else add("source", "passed", `The organization's data lives here, in region ${source}.`);

    const region = await options.describe(target);
    if (!region) add("target", "blocked", `No region ${target} is registered. A deployment administrator registers it first.`);
    else if (target === source) add("target", "blocked", `The organization already belongs to region ${target}.`);
    else {
      const lacking = NEEDED.filter((ability) => !region.storage.includes(ability));
      if (lacking.length) add("target", "blocked", `Region ${target} is not registered as keeping ${lacking.join(" and ")}, which an organization needs wherever it lives.`);
      else add("target", "passed", `Region ${target}${region.place ? ` (${region.place})` : ""} keeps ${region.storage.join(", ")}.`);
    }
    add("policy", "passed", `The organization's residency policy allows its data to be kept in region ${target}.`);

    // Work in progress is not lost: at the cut-over it is asked to wait, and goes on once the switch has ended.
    const busy = (await tasks.list({ workspace, states: ["queued", "running", "waiting", "retrying"], limit: 500 })).filter((task) => task.id !== ownTask);
    if (busy.length) add("tasks", "warning", `${busy.length} ${busy.length === 1 ? "task of the organization is" : "tasks of the organization are"} in progress. At the cut-over they wait, and go on after the switch.`);
    else add("tasks", "passed", "No task of the organization is in progress.");

    // What reaches outside the workspace stays where it is: each provider's region is checked against the policy as it will apply.
    const policy = await residency.policyOf(workspace);
    const declared = (await residency.providers(workspace)).flatMap((entry) => entry.providers);
    const outside = declared.filter((provider) => {
      const line = provider.stores ? policy.store : policy.process;
      return line.limited && !(provider.region && (provider.region === target || line.permitted.includes(provider.region)));
    });
    if (outside.length) add("providers", "warning", `After the move the residency policy would not allow ${outside.map((provider) => `${provider.name} (${provider.region ?? "no region declared"})`).join(", ")}.`);
    else add("providers", "passed", declared.length ? "Every provider the organization uses stays within its residency policy after the move." : "No provider has declared where it stores or processes data.");

    let inventory: { kind: string; items: number }[] = [];
    if (!transport) {
      add("transport", "blocked", "This deployment has nothing that carries data to another region: it runs one region. Several regions are several cells, each with its own stores.");
    } else if (region && target !== source) {
      const seen = await transport.inspect({ id: "", workspace, source, target });
      findings.push(...seen.findings);
      inventory = seen.inventory;
    }
    return { source, assignmentVersion: assignment?.version ?? 0, findings, inventory };
  }

  async function failed(context: ExecutionContext, move: MigrationRecord, error: unknown, from: MigrationState[]): Promise<MigrationRecord> {
    const refusal = isWorkspaceError(error) ? { code: error.code, message: error.message } : { code: "internal", message: error instanceof Error ? error.message : String(error) };
    const ended = await advance(move, from, { error: refusal, endedAt: now() }, { state: "failed", note: refusal.message }, (next) => told(context, next).then(() => undefined));
    if (ended.moved) {
      // What was copied is of no use to anyone; the organization is where it was.
      await transport?.discard(refOf(move)).catch(() => undefined);
      await logged(context, ended.move, isWorkspaceError(error) ? error.code : "internal");
    }
    return ended.move;
  }

  const active: MigrationState[] = ["queued", "checking", "copying", "cutover", "verifying"];

  async function run(input: { migration: string }, task: TaskRun) {
    const { context, signal } = task;
    const found = await repository.migration(context.workspace, input.migration);
    if (!found) throw new WorkspaceError("not_found", "The move this task was to carry out is no longer there.");
    let move = found;
    const summary = () => ({ migration: move.id, state: move.state, source: move.source, target: move.target });
    if (migrationEnded(move.state)) return summary();
    const ref = refOf(move);
    /** Whether someone ended the move while a step was under way. Then what was copied is removed and the task ends. */
    let discarded = false;
    const discard = async () => {
      if (discarded) return;
      discarded = true;
      await transport?.discard(ref).catch(() => undefined);
    };
    const stopped = async () => {
      const current = await repository.migration(move.workspace, move.id);
      if (current && !migrationEnded(current.state)) return false;
      if (current) move = current;
      await discard();
      return true;
    };
    const step = async (from: MigrationState[], change: Partial<MigrationRecord>, entry?: { state: MigrationState; note?: string }, announce = false) => {
      const result = await advance(move, from, change, entry, announce ? (next) => told(context, next).then(() => undefined) : undefined);
      move = result.move;
      return result.moved;
    };
    /** Stops where the attempt was asked to stop: it timed out, was cancelled, or lost its turn. */
    const alive = () => { if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("aborted"); };
    try {
      if (!transport) throw new WorkspaceError("precondition_failed", "This deployment has nothing that carries data to another region.");
      if (move.state === "queued" || move.state === "checking") {
        if (!await step(["queued", "checking"], {}, move.state === "queued" ? { state: "checking" } : undefined)) return summary();
        // What was true when the plan was made is asked again now that it runs: the policy first, which refuses outright.
        await residency.check(context, "store", { service: "region.migration", region: move.target, resources: [{ workspace: move.workspace, type: "region.migration", id: move.id }] });
        const seen = await inspect(context, move.target, task.task.id);
        if (seen.assignmentVersion !== move.assignmentVersion) throw new WorkspaceError("conflict", "The organization's region changed since this move was planned. Plan it again.");
        const stops = blocking(seen.findings);
        if (stops.length) throw new WorkspaceError("precondition_failed", `The move cannot start: ${stops.map((finding) => finding.message).join(" ")}`);
        if (!await step(["checking"], { findings: seen.findings, inventory: seen.inventory }, { state: "copying" })) return summary();
      }
      let checkpoint = (task.checkpoint as { copy?: unknown } | undefined)?.copy;
      const copy = async (final: boolean) => {
        for (;;) {
          alive();
          if (!final && await stopped()) return false;
          const part = await transport.copy(ref, checkpoint, { final, signal });
          checkpoint = part.checkpoint;
          alive();
          try {
            await task.saveCheckpoint({ copy: checkpoint });
          } catch (error) {
            // The attempt may not write any more: the move was cancelled, the task was, or another process has it.
            if (await stopped()) return false;
            if ((await tasks.get(task.task.id))?.cancelRequested) throw new Stopped("The task was cancelled.");
            throw new Superseded(error instanceof Error ? error.message : String(error));
          }
          if (!await step(final ? ["cutover"] : ["copying"], { copied: part.copied })) return false;
          if (part.done) return true;
        }
      };
      if (move.state === "copying") {
        if (!await copy(false)) { await stopped(); return summary(); }
        // From here until the switch nothing of the organization is written anywhere: the check answers so.
        if (!await step(["copying"], {}, { state: "cutover" }, true)) { await stopped(); return summary(); }
        await logged(context, move, "done");
      }
      if (move.state === "cutover") {
        if (!move.recoveryPoint) {
          const point = await transport.freeze(ref);
          await step(["cutover"], { recoveryPoint: { id: point.id, at: now(), assignmentVersion: move.assignmentVersion } });
        }
        if (!await copy(true)) return summary();
        if (!await step(["cutover"], {}, { state: "verifying" })) return summary();
      }
      if (move.state === "verifying") {
        alive();
        const stops = blocking(await transport.verify(ref));
        if (stops.length) throw new WorkspaceError("precondition_failed", `The target does not hold what the source holds: ${stops.map((finding) => finding.message).join(" ")}`);
        alive();
        // The switch: the assignment, the move's end, the events, the record and the old copies' task, together or not at all.
        const at = now();
        const until = at + move.oldCopiesDays * DAY;
        const switched = await repository.atomically(async (store) => {
          const current = await store.migration(move.workspace, move.id);
          if (current?.state !== "verifying") return undefined;
          const assignment = await store.assignment(move.workspace);
          if ((assignment?.version ?? 0) !== current.assignmentVersion) throw new WorkspaceError("conflict", "The organization's region changed since this move was planned.");
          const version = current.assignmentVersion + 1;
          await store.putAssignment({ workspace: move.workspace, region: move.target, version, assignedAt: at, assignedBy: current.authorizedBy ?? person(context), migration: move.id });
          const next = stamped(current, { switchedAt: at, endedAt: at, oldCopies: { state: "kept", until } }, { state: "completed", note: `The organization belongs to region ${move.target}.` });
          await store.putMigration(next);
          await events.publish(context, assignmentChanged.type, { region: move.target, previous: move.source, version, migration: move.id }, { subject: move.workspace });
          await told(context, next);
          // The old copies are the workspace's to remove, weeks from now, whether or not whoever started the move is still here.
          await tasks.enqueue(OLD_COPIES_TASK, { migration: move.id }, { workspace: move.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: context.requestId, correlationId: context.correlationId ?? context.requestId },
            { runAfter: until, idempotencyKey: `old-copies:${move.id}` });
          return next;
        });
        if (!switched) return summary();
        move = switched;
        await logged(context, move, "done");
      }
      return summary();
    } catch (error) {
      const why = error instanceof Stopped ? "cancelled" : signal.aborted ? (signal.reason as Error | undefined)?.message : undefined;
      // Another process took the task over: it goes on from where this one stood.
      if (error instanceof Superseded || why === "lost") throw error;
      if (await stopped()) return summary();
      // Someone stopped the task itself. Before the switch that is always safe: the organization is where it was.
      if (why === "cancelled") {
        const ended = await advance(move, active, { endedAt: now() }, { state: "cancelled", note: "Its task was cancelled." }, (next) => told(context, next).then(() => undefined));
        move = ended.move;
        if (ended.moved) { await discard(); await logged(context, move, "conflict"); }
        return summary();
      }
      const last = task.task.attempts >= task.task.maxAttempts;
      const frozen = migrationFreezes(move.state);
      const passing = !isWorkspaceError(error) || error.code === "unavailable" || error.code === "rate_limited" || error.code === "internal";
      // Before the cut-over a failure that may pass is tried again from where the copy stands. In the cut-over nothing
      // waits: the organization is frozen, so the switch is taken back at once.
      if (passing && !frozen && !last) throw error;
      move = await failed(context, move, error, active);
      if (frozen) throw new WorkspaceError("precondition_failed", `The switch was taken back and the organization stays in region ${move.source}: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  async function removeOldCopies(input: { migration: string }, task: TaskRun) {
    const move = await repository.migration(task.context.workspace, input.migration);
    if (!move || move.state !== "completed" || move.oldCopies?.state !== "kept") return { migration: input.migration, removed: false };
    if (!transport) throw new WorkspaceError("precondition_failed", "This deployment has nothing that reaches the region the old copies are in.");
    await transport.removeOldCopies(refOf(move));
    const result = await repository.atomically(async (store) => {
      const current = await store.migration(move.workspace, move.id);
      if (!current || current.oldCopies?.state !== "kept") return undefined;
      const next = stamped(current, { oldCopies: { ...current.oldCopies, state: "removed", removedAt: now() } }, { state: "completed", note: `The old copies in region ${move.source} were removed.` });
      await store.putMigration(next);
      return next;
    });
    if (result) await logged(task.context, result, "done");
    return { migration: move.id, removed: Boolean(result) };
  }

  tasks.defineQueue({
    // One move at a time in a process, and one per organization: a move is heavy for both regions. An attempt may
    // take hours; what it copied is kept, so the next goes on from there.
    name: REGION_QUEUE, concurrency: 1, timeoutMs: 6 * 60 * 60_000, maxWaiting: 10_000, maxWaitingPerOrganization: 100, organizationShare: 1,
    breaker: { failures: 5, cooldownMs: 60_000 },
  });
  tasks.define({ kind: MOVE_TASK, queue: REGION_QUEUE, maxAttempts: 10, description: "Moves an organization's data to another region and switches the organization to it.", run });
  tasks.define({ kind: OLD_COPIES_TASK, queue: REGION_QUEUE, maxAttempts: 10, description: "Removes the copies a completed move left in the region the organization came from.", run: removeOldCopies });

  const moves: Moves = {
    async plan(context, input) {
      const target = input.target.trim().toLowerCase();
      // Forbidden by the policy, the plan is not made at all, and the refusal is recorded.
      await residency.check(context, "store", { service: "region.migration", region: target });
      if (!await options.describe(target)) throw new WorkspaceError("not_found", `No region ${target} is registered. region.region.list names the regions.`, { hintCapabilities: ["region.region.list"] });
      if (await residency.regionOf(context.workspace) === target) throw new WorkspaceError("conflict", `The organization already belongs to region ${target}.`);
      // Asked before the target is looked at, and again where the plan is kept: two plans at once leave one.
      const busy = (other: MigrationRecord | undefined) => {
        if (other) throw new WorkspaceError("conflict", `A move to region ${other.target} is ${other.state === "planned" ? "planned" : "under way"}. Cancel it before planning another.`, { detail: { migration: other.id, state: other.state }, hintCapabilities: ["region.migration.cancel"], hint: "`region.migration.cancel` ends it." });
      };
      busy(await repository.activeMigration(context.workspace));
      const seen = await inspect(context, target);
      const days = await configuration.value<number>(oldCopiesKey, { organization: context.workspace }) ?? 30;
      const by = person(context);
      return repository.atomically(async (store) => {
        busy(await store.activeMigration(context.workspace));
        const at = now();
        const move: MigrationRecord = {
          id: randomUUID(), workspace: context.workspace, source: seen.source, target, state: "planned", version: 1, assignmentVersion: seen.assignmentVersion,
          findings: seen.findings, inventory: seen.inventory, oldCopiesDays: days, ...(input.note?.trim() ? { note: input.note.trim() } : {}),
          requestedAt: at, requestedBy: by, history: [{ at, state: "planned", by }],
        };
        await store.putMigration(move);
        await told(context, move);
        return move;
      });
    },
    async execute(context, input) {
      const by = person(context);
      const started = await repository.atomically(async (store) => {
        const move = await store.migration(context.workspace, input.id);
        if (!move) throw new WorkspaceError("not_found", "There is no such move in this organization. region.migration.list names them.", { hintCapabilities: ["region.migration.list"] });
        if (move.state !== "planned") throw new WorkspaceError("conflict", `This move is ${move.state}; only a planned one is started.`);
        if (move.version !== input.expectedVersion) throw new WorkspaceError("conflict", `The plan changed since it was read (version ${move.version}, read at ${input.expectedVersion}). Read it again before starting it.`);
        const stops = blocking(move.findings);
        if (stops.length) throw new WorkspaceError("precondition_failed", `The plan cannot be started: ${stops.map((finding) => finding.message).join(" ")}`, { detail: { findings: stops.map((finding) => finding.check) } });
        const task = await tasks.enqueue(MOVE_TASK, { migration: move.id }, context, { idempotencyKey: `move:${move.id}` });
        const next = stamped(move, { authorizedAt: now(), authorizedBy: by, task: task.id }, { state: "queued", by });
        await store.putMigration(next);
        await told(context, next);
        return next;
      });
      return started;
    },
    async cancel(context, input) {
      const by = person(context);
      const cancelled = await repository.atomically(async (store) => {
        const move = await store.migration(context.workspace, input.id);
        if (!move) throw new WorkspaceError("not_found", "There is no such move in this organization. region.migration.list names them.", { hintCapabilities: ["region.migration.list"] });
        if (migrationEnded(move.state)) throw new WorkspaceError("conflict", `This move has ended: it is ${move.state}.`);
        if (migrationFreezes(move.state)) throw new WorkspaceError("conflict", "The switch is under way. It ends by itself within moments, completed or taken back; it cannot be stopped in between.");
        const next = stamped(move, { endedAt: now() }, { state: "cancelled", by });
        await store.putMigration(next);
        await told(context, next);
        return next;
      });
      // The task notices at its next step, removes what it copied and ends; one that has not begun never runs.
      if (cancelled.task) await tasks.cancel(cancelled.task).catch(() => undefined);
      return cancelled;
    },
    async get(workspace, id) {
      const move = await repository.migration(workspace, id);
      if (!move) throw new WorkspaceError("not_found", "There is no such move in this organization. region.migration.list names them.", { hintCapabilities: ["region.migration.list"] });
      return moves.settle(move);
    },
    async list(workspace, limit) {
      return Promise.all((await repository.migrations(workspace, limit)).map((move) => moves.settle(move)));
    },
    async settle(move) {
      if (migrationEnded(move.state) || move.state === "planned" || !move.task) return move;
      const task = await tasks.get(move.task);
      if (task && !finished(task.state)) return move;
      // The task is gone or ended, and the move is not: nothing will carry it on.
      const context: ExecutionContext = { workspace: move.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() };
      const reason = task?.error?.message ?? (task ? `Its task ended ${task.state}.` : "Its task is no longer kept.");
      return failed(context, move, new WorkspaceError("precondition_failed", `The move stopped before the switch and the organization stays in region ${move.source}: ${reason}`), active);
    },
  };
  return moves;
}
