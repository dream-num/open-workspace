import { randomUUID } from "node:crypto";
import {
  FLOW_SCHEDULE_METADATA, flowEvents, type FlowCalendarRef, type FlowDocument, type FlowFinding, type FlowSchedule, type FlowScheduleOccurrence, type FlowScheduleSettings,
} from "@open-workspace/automation-contracts";
import { durationParts, isoDuration, type DurationParts, type FlowDuration } from "@open-workspace/automation-contracts/durable";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { automationDstPolicy, type DstPolicy, type Instant, type LocalDateTime, type TimeZoneId } from "@open-workspace/core/localization";
import { isWorkingDay, type BusinessCalendarRules } from "@open-workspace/intl/business";
import { cronOccurrences, parseCron, planOccurrence } from "@open-workspace/intl/recurrence";
import { dateOf, epochMilliseconds, instant, type ITimeService } from "@open-workspace/intl/time";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { addDuration } from "./durations.ts";
import type { ArmedSchedule, AutomationRepository, DocumentFlow, DocumentRun } from "./repository.ts";
import type { startRunner } from "./runner.ts";

/*
 * Flows on a schedule (G4; GLB-030 to GLB-032, GLB-034; FLW-014). A flow's `schedule.cron` names local times; the
 * zone they are in, what to do with the hours daylight saving time skips or repeats, the business calendar whose
 * working days it keeps to and what becomes of occurrences that were missed are fixed when the flow is turned on and
 * kept beside it. From then on the schedule depends on nothing else: not on where its owner travels, not on the
 * server's own zone, and not on a newer version of the calendar until the flow names it.
 *
 * One task waits for the next planned occurrence. When its time comes it starts the run of that occurrence, named by
 * the occurrence's local time, and puts the task for the one after it in the queue, all in one change. A run is added
 * once per flow and occurrence, so a task tried again, a server that comes back, a rule that is changed and planned
 * again, and a zone whose rules moved the instant never run the same occurrence twice. The task of an older arming
 * or revision finds that it is no longer what the flow waits for and does nothing.
 *
 * Time zone rules change. The release each instant was worked out with is kept; when the server starts with another
 * one, the next occurrence of every schedule is worked out again from its local time, and where the instant moved
 * that is published. What already ran is not touched.
 */

export const FIRE = "automation.schedule.fire";
/** How far ahead a schedule is searched for a time that runs, through skipped hours and days off: a rule that gives nothing in so many is taken to have none. */
const SEARCH = 5000;

/**
 * The schedule a definition has, when its starter is a time: a cron expression (G4), or a length of time between
 * runs (`every`) or after the last one ended (`after`, F3), with how the document says to read it.
 */
export function scheduleOf(definition: FlowDocument): { cron?: string; every?: FlowDuration; after?: FlowDuration; settings: FlowScheduleSettings } | undefined {
  const schedule = definition.schedule as { cron?: unknown; every?: unknown; after?: unknown } | undefined;
  const timed = typeof schedule?.cron === "string" ? { cron: schedule.cron } : schedule?.every !== undefined ? { every: schedule.every as FlowDuration }
    : schedule?.after !== undefined ? { after: schedule.after as FlowDuration } : undefined;
  if (!timed) return undefined;
  const settings = definition.document?.metadata?.[FLOW_SCHEDULE_METADATA];
  return { ...timed, settings: settings && typeof settings === "object" && !Array.isArray(settings) ? settings as FlowScheduleSettings : {} };
}

/** The shortest length of time between two runs of a flow on `every`: one minute, Power Automate's shortest recurrence. */
const SHORTEST = 60_000;
/** The parts of an `every` or `after`, when the schedule is one. */
const intervalOf = (schedule: Pick<FlowSchedule, "every" | "after">): DurationParts | undefined => {
  const given = schedule.every ?? schedule.after;
  return given === undefined ? undefined : durationParts(given);
};

/** What is wrong with a definition's schedule, each with how to put it right: the checks before turning on (FLW-020). */
export function scheduleFindings(definition: FlowDocument, time: ITimeService): FlowFinding[] {
  const findings: FlowFinding[] = [];
  const error = (code: string, message: string, fix: string, pointer: string) => { findings.push({ severity: "error", code, message, fix, pointer }); };
  const found = scheduleOf(definition);
  if (!found) return findings;
  if (found.cron !== undefined) {
    try { parseCron(found.cron); } catch (problem) {
      error("schedule_cron", isWorkspaceError(problem) ? problem.message : "The schedule is not a cron expression.", "Write minute, hour, day of the month, month and day of the week, such as 0 9 * * 1-5 for weekdays at nine.", "/schedule/cron");
    }
  } else {
    const field = found.every !== undefined ? "every" : "after";
    const parts = durationParts(found.every ?? found.after);
    if (!parts) error("schedule_duration", `schedule.${field} is not a length of time.`, "Give an ISO 8601 duration such as PT15M or P1D, or days, hours, minutes and seconds. Months and years are no fixed length: use a cron expression for them.", `/schedule/${field}`);
    else if (field === "every" && parts.days === 0 && parts.ms < SHORTEST) error("schedule_duration", "A flow runs once a minute at most.", "Give a minute or more.", "/schedule/every");
    if (found.settings.calendar !== undefined) error("schedule_calendar", "A business calendar applies to the times of a cron expression, not to a length of time.", "Remove the calendar, or give the times as a cron expression.", `/document/metadata/${FLOW_SCHEDULE_METADATA}/calendar`);
  }
  const at = `/document/metadata/${FLOW_SCHEDULE_METADATA}`;
  const raw = definition.document?.metadata?.[FLOW_SCHEDULE_METADATA];
  if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) {
    error("schedule_settings", "The schedule's settings are not an object.", "Give timeZone, dst, calendar and expired as fields of document.metadata.schedule, or leave it out.", at);
    return findings;
  }
  const { timeZone, dst, calendar, expired, ...unknown } = found.settings as FlowScheduleSettings & Record<string, unknown>;
  for (const name of Object.keys(unknown)) error("schedule_settings", `${name} is not a setting of a schedule.`, "The settings are timeZone, dst, calendar and expired.", `${at}/${name}`);
  if (timeZone !== undefined && !time.isZone(timeZone)) error("schedule_zone", `"${String(timeZone)}" is not a time zone this server knows.`, "Name an IANA time zone, such as America/New_York, or leave it out to use your own.", `${at}/timeZone`);
  if (dst !== undefined) {
    const policy = dst as Partial<DstPolicy> | null;
    if (!policy || !["skip", "shiftForward"].includes(policy.skipped as string) || !["earlier", "later"].includes(policy.repeated as string)) {
      // Nobody is there to ask when a scheduled run meets such an hour, so `reject` is not a policy a flow can have.
      error("schedule_dst", "The schedule does not say what to do with a time that daylight saving skips or repeats.", "Set dst.skipped to skip or shiftForward and dst.repeated to earlier or later, or leave dst out for skip and earlier.", `${at}/dst`);
    }
  }
  if (calendar !== undefined) {
    const ref = calendar as Partial<FlowCalendarRef> | null;
    if (!ref || typeof ref.id !== "string" || !ref.id || !Number.isInteger(ref.version) || (ref.version as number) < 1) {
      error("schedule_calendar", "The schedule's business calendar is not named with its version.", "Give calendar as { id, version }: the version is what keeps the schedule from changing when the calendar does.", `${at}/calendar`);
    }
  }
  if (expired !== undefined && expired !== "cancel" && expired !== "keep") error("schedule_expired", "expired is neither cancel nor keep.", "Set expired to cancel, to record a missed occurrence as not run, or keep, to run it late.", `${at}/expired`);
  return findings;
}

export interface ScheduleOptions {
  repository: AutomationRepository;
  tasks: Tasks;
  events: Events;
  registry: CapabilityRegistry;
  runner: ReturnType<typeof startRunner>;
  time: ITimeService;
  /** The most runs one flow starts in 24 hours. */
  runsPerDay(workspace: string): Promise<number>;
}

export function startSchedules(options: ScheduleOptions) {
  const { repository, tasks, events, registry, runner, time } = options;

  /** The rules of the calendar a schedule keeps to, at the version it names, read as whoever the flow runs as. */
  async function rulesOf(calendar: FlowCalendarRef | undefined, context: ExecutionContext): Promise<BusinessCalendarRules | undefined> {
    if (!calendar) return undefined;
    if (!registry.definitions().some((definition) => definition.id === "calendar.businesscalendar.get")) throw new WorkspaceError("not_enabled", "The schedule keeps to a business calendar, and this server has no calendar module.");
    const { idempotencyKey: _key, preview: _preview, ...asked } = context;
    const found = await registry.execute("calendar.businesscalendar.get", { id: calendar.id, version: calendar.version }, asked) as { rules: BusinessCalendarRules };
    return found.rules;
  }

  /** A schedule's occurrences after a local time, in the order of the wall clock, each with why it runs or does not. */
  function* planned(schedule: Pick<FlowSchedule, "timeZone" | "dst"> & { cron: string }, after: LocalDateTime, rules: BusinessCalendarRules | undefined): Generator<FlowScheduleOccurrence> {
    for (const occurrence of cronOccurrences(time, parseCron(schedule.cron), schedule.timeZone, schedule.dst, after)) {
      if (rules && !isWorkingDay(rules, dateOf(occurrence.occurrence))) yield { occurrence: occurrence.occurrence, applied: "nonWorkingDay" };
      else yield occurrence;
    }
  }
  /** The first occurrence after a local time that runs, and after an instant when one is given. */
  function nextRun(schedule: Pick<FlowSchedule, "timeZone" | "dst"> & { cron: string }, after: LocalDateTime, rules: BusinessCalendarRules | undefined, later?: Instant) {
    let looked = 0;
    for (const occurrence of planned(schedule, after, rules)) {
      if (++looked > SEARCH) break;
      // In an hour the clocks show twice, a time that names its first showing may already be past.
      if (occurrence.at && (!later || occurrence.at > later)) return { occurrence: occurrence.occurrence, at: occurrence.at };
    }
    return undefined;
  }

  const settingsOf = (rule: { cron?: string; every?: FlowDuration; after?: FlowDuration }, settings: FlowScheduleSettings, context: ExecutionContext) => {
    const defaults: FlowSchedule["defaults"] = [];
    const or = <T,>(name: FlowSchedule["defaults"][number], given: T | undefined, fallback: () => T): T => { if (given !== undefined) return given; defaults.push(name); return fallback(); };
    const timeZone = or<TimeZoneId>("timeZone", settings.timeZone, () => {
      const own = context.localization?.timeZone;
      // A schedule is never read in the server's own zone because nothing else was at hand (GLB-060).
      if (!own) throw new WorkspaceError("precondition_failed", "The schedule names no time zone and the caller has none. Set document.metadata.schedule.timeZone.");
      return own;
    });
    if (!time.isZone(timeZone)) throw new WorkspaceError("invalid_input", `"${timeZone}" is not a time zone this server knows.`);
    const dst = or<DstPolicy>("dst", settings.dst, () => ({ ...automationDstPolicy }));
    const expired = or<"cancel" | "keep">("expired", settings.expired, () => "cancel");
    const interval = rule.every ?? rule.after;
    const parts = interval === undefined ? undefined : durationParts(interval);
    if (rule.cron !== undefined) parseCron(rule.cron);
    else if (!parts) throw new WorkspaceError("invalid_input", "The schedule's length of time is not an ISO 8601 duration.");
    const timed = rule.cron !== undefined ? { cron: rule.cron } : rule.every !== undefined ? { every: isoDuration(parts!) } : { after: isoDuration(parts!) };
    return { ...timed, timeZone, dst, ...(settings.calendar ? { calendar: { id: settings.calendar.id, version: settings.calendar.version } } : {}), expired, defaults };
  };

  /** What a definition's schedule runs by when it is turned on now, by this caller: every default fixed, the first occurrence planned. */
  async function arm(definition: FlowDocument, revision: number, context: ExecutionContext): Promise<ArmedSchedule | undefined> {
    const found = scheduleOf(definition);
    if (!found) return undefined;
    // Authoritative scheduling runs where the zones can be trusted and their release is known, or not at all (GLB-034, GLB-060).
    time.assertAuthoritative();
    const fixed = settingsOf(found, found.settings, context);
    const now = time.now();
    if (fixed.cron === undefined) {
      // `every` runs first one length of time after it is turned on; `after` runs at once, and again that long after each run ends.
      const at = fixed.every !== undefined ? addDuration(time, epochMilliseconds(now), intervalOf(fixed)!, fixed.timeZone, fixed.dst) : epochMilliseconds(now);
      return { ...fixed, revision, tzdb: time.databaseVersion(), armedAt: epochMilliseconds(now), next: occurrenceAt(at, fixed.timeZone) };
    }
    const rules = await rulesOf(fixed.calendar, context);
    const next = nextRun(fixed as typeof fixed & { cron: string }, time.toLocal(now, fixed.timeZone), rules, now);
    return { ...fixed, revision, tzdb: time.databaseVersion(), armedAt: epochMilliseconds(now), ...(next ? { next } : {}) };
  }

  /** An occurrence of a schedule by a length of time: the wall clock it shows in the zone, and its instant. */
  const occurrenceAt = (ms: number, zone: TimeZoneId) => ({ occurrence: time.toLocal(instant(ms), zone), at: instant(ms) });

  const keyOf = (flow: DocumentFlow, schedule: ArmedSchedule) => `${flow.id}:${schedule.revision}:${schedule.armedAt}:${schedule.next!.occurrence}:${schedule.next!.at}`;

  /** Puts the task for a flow's next occurrence in the queue, inside the change that plans it, and answers the flow as it is kept. */
  async function wait(store: AutomationRepository, flow: DocumentFlow): Promise<DocumentFlow> {
    const schedule = flow.schedule;
    if (!schedule?.next || !flow.enabled || !flow.enabledBy || flow.activeRevision === undefined) {
      if (schedule?.task) { const { task: _task, ...rest } = schedule; flow = { ...flow, schedule: rest }; }
      await store.putDocumentFlow(flow);
      return flow;
    }
    const context = runner.taskContext({ workspace: flow.workspace, actor: flow.enabledBy, correlationId: randomUUID() });
    const task = await tasks.enqueue(FIRE, { flow: flow.id, revision: schedule.revision, armedAt: schedule.armedAt, occurrence: schedule.next.occurrence, at: schedule.next.at }, context,
      { idempotencyKey: keyOf(flow, schedule), runAfter: epochMilliseconds(schedule.next.at), priority: "batch" });
    const kept = { ...flow, schedule: { ...schedule, task: task.id } };
    await store.putDocumentFlow(kept);
    return kept;
  }

  /** Stops waiting for a flow's occurrence: the flow was turned off, or another revision took over. The task would do nothing anyway. */
  async function release(flow: DocumentFlow | undefined) {
    if (flow?.schedule?.task) await tasks.cancel(flow.schedule.task).catch(() => undefined);
  }

  /**
   * Works a flow's next occurrence out again under the rules in force, when it was planned with another release of
   * the time zone database: the same local time, and the instant it is now. Where the instant moved, that is published
   * and the task that waited for the old one is let go. Answers whether it moved.
   */
  async function replan(flow: DocumentFlow): Promise<boolean> {
    const schedule = flow.schedule;
    if (!schedule?.next || !flow.enabledBy || schedule.tzdb === time.databaseVersion()) return false;
    // A length of time is counted from instants: new rules move no instant already planned.
    if (schedule.cron === undefined) return false;
    const context = runner.runContext({ workspace: flow.workspace, actor: flow.enabledBy, correlationId: randomUUID() });
    // Past instants stay; a future local time gets the instant the rules in force give it.
    const again = planOccurrence(time, schedule.next.occurrence, schedule.timeZone, schedule.dst);
    const rules = again.at ? undefined : await rulesOf(schedule.calendar, context);
    const next = again.at ? { occurrence: again.occurrence, at: again.at } : nextRun(schedule as ArmedSchedule & { cron: string }, schedule.next.occurrence, rules);
    const moved = next?.occurrence !== schedule.next.occurrence || next.at !== schedule.next.at;
    const rescheduled = await repository.atomically(async (store) => {
      const current = await store.documentFlow(flow.workspace, flow.id, "update");
      if (!current?.enabled || current.schedule?.task !== schedule.task || current.schedule?.armedAt !== schedule.armedAt) return false;
      const { next: _next, task: _task, ...rest } = schedule;
      await wait(store, { ...current, schedule: { ...rest, tzdb: time.databaseVersion(), ...(next ? { next } : {}), ...(!moved && schedule.task ? { task: schedule.task } : {}) } });
      if (moved) {
        await events.publish(context, flowEvents.rescheduled.type, {
          id: flow.id, revision: schedule.revision, occurrence: schedule.next!.occurrence, was: schedule.next!.at,
          ...(next?.occurrence === schedule.next!.occurrence ? { now: next.at } : {}), tzdb: { was: schedule.tzdb, now: time.databaseVersion() },
        }, { subject: flow.id });
      }
      return moved;
    });
    if (rescheduled) await release(flow);
    return rescheduled;
  }
  /** Whether one release of the time zone database is older than another: they are named by year and letter, 2026a before 2026b before 2027a. */
  const older = (one: string, other: string) => /^\d{4}[a-z]+$/.test(one) && /^\d{4}[a-z]+$/.test(other) && (one.slice(0, 4) < other.slice(0, 4) || (one.slice(0, 4) === other.slice(0, 4) && (one.length < other.length || (one.length === other.length && one < other))));

  tasks.define({
    kind: FIRE, queue: "automation", maxAttempts: 5,
    description: "Starts the run of one planned occurrence of a flow on a schedule, once, and plans the occurrence after it.",
    async run(input: { flow: string; revision: number; armedAt: number; occurrence: LocalDateTime; at: Instant }, { context }) {
      const waiting = (flow: DocumentFlow | undefined): flow is DocumentFlow & { schedule: ArmedSchedule } => Boolean(flow?.enabled && flow.enabledBy && flow.activeRevision === input.revision
        && flow.schedule && flow.schedule.revision === input.revision && flow.schedule.armedAt === input.armedAt
        && flow.schedule.next?.occurrence === input.occurrence && flow.schedule.next.at === input.at);
      const flow = await repository.documentFlow(context.workspace, input.flow);
      // An older revision's or arming's occurrence: the flow no longer waits for it, and it is not run.
      if (!waiting(flow)) return { skipped: "The flow no longer waits for this occurrence." };
      const now = time.now();
      if (now < input.at) throw new RetryLater("The occurrence is not due yet.", epochMilliseconds(input.at) - epochMilliseconds(now));
      time.assertAuthoritative();
      // Planned by a server with older time zone data, as while servers are replaced one by one: the instant is checked
      // against the rules here before anything runs. A server with older data than the schedule's leaves the plan as it is.
      if (older(flow.schedule.tzdb, time.databaseVersion()) && await replan(flow)) return { skipped: "The time zone rules changed, and the occurrence was planned again." };
      const schedule = flow.schedule;
      let following: { occurrence: LocalDateTime; at: Instant } | undefined;
      let expired: boolean;
      const interval = intervalOf(schedule);
      if (schedule.cron !== undefined) {
        const rules = await rulesOf(schedule.calendar, context);
        following = nextRun(schedule as ArmedSchedule & { cron: string }, input.occurrence, rules);
        // Its time passed and the one after it is due as well: it expired while nothing could run it.
        expired = Boolean(following && following.at <= now);
      } else if (schedule.every !== undefined && interval) {
        // As with cron: when the one after is due as well, this one expired. Those missed in between are passed over,
        // so that a server that was down runs the newest missed one late and does not work through every one of them.
        const add = (from: number) => addDuration(time, from, interval, schedule.timeZone, schedule.dst);
        let at = add(epochMilliseconds(input.at));
        for (let passed = 0; add(at) <= epochMilliseconds(now) && passed < SEARCH; passed++) at = add(at);
        expired = at <= epochMilliseconds(now);
        following = occurrenceAt(at, schedule.timeZone);
      } else {
        // `after`: the next run is planned when this one ends.
        expired = false;
      }
      const runsPerDay = await options.runsPerDay(context.workspace);
      return repository.atomically(async (store) => {
        const latest = await store.documentFlow(context.workspace, input.flow, "update");
        if (!waiting(latest)) return { skipped: "The flow no longer waits for this occurrence." };
        // A schedule by a length of time names its runs by their instants: its wall-clock times may come twice.
        const outcome = await runner.scheduled(store, latest, { occurrence: input.occurrence, at: input.at, timeZone: schedule.timeZone, ...(schedule.cron === undefined ? { name: input.at } : {}) }, runsPerDay, expired && schedule.expired === "cancel" ? "expired" : undefined);
        const { next: _next, task: _task, ...rest } = latest.schedule;
        await wait(store, { ...latest, schedule: { ...rest, tzdb: time.databaseVersion(), ...(following ? { next: following } : {}) } });
        return { occurrence: input.occurrence, outcome, ...(following ? { next: following.occurrence } : {}) };
      });
    },
  });

  /**
   * Looks over every schedule that is on, when the server starts: a next occurrence worked out with another release
   * of the time zone database is worked out again from its local time, and every schedule gets its waiting task back
   * if it lost it. Answers what it moved and what it could not look after.
   */
  async function reconcile(): Promise<{ rescheduled: number; problems: { flow: string; message: string }[] }> {
    const report = { rescheduled: 0, problems: [] as { flow: string; message: string }[] };
    let flows: DocumentFlow[];
    try { flows = await repository.scheduledDocuments(); } catch (problem) {
      report.problems.push({ flow: "*", message: problem instanceof Error ? problem.message : String(problem) });
      return report;
    }
    if (flows.length && !time.runtime().authoritative) {
      report.problems.push({ flow: "*", message: "Time zones cannot be relied on in this environment, so no schedule is planned by it." });
      return report;
    }
    /** A waiting task that failed for good or was cancelled while its flow still waits for it is put back in the queue. */
    const revive = async (kept: DocumentFlow) => {
      const task = kept.schedule?.task ? await tasks.get(kept.schedule.task) : undefined;
      if (task && (task.state === "failed" || task.state === "cancelled")) await tasks.retry(task.id);
    };
    for (const flow of flows) {
      try {
        const schedule = flow.schedule!;
        if (!flow.enabledBy || !schedule.next) continue;
        // Only a plan made with older data is worked out again: a server with older data than the plan's leaves it as it is.
        if (older(schedule.tzdb, time.databaseVersion()) && await replan(flow)) { report.rescheduled++; continue; }
        await revive(await repository.atomically(async (store) => wait(store, (await store.documentFlow(flow.workspace, flow.id, "update")) ?? flow)));
      } catch (problem) {
        report.problems.push({ flow: flow.id, message: problem instanceof Error ? problem.message : String(problem) });
      }
    }
    return report;
  }

  /** When a schedule would run, without saving anything: its next occurrences, with the settings that were left to their defaults. */
  async function preview(input: { cron: string; timeZone?: TimeZoneId; dst?: DstPolicy; calendar?: FlowCalendarRef; after?: Instant; count?: number }, context: ExecutionContext) {
    const fixed = settingsOf({ cron: input.cron }, { ...(input.timeZone ? { timeZone: input.timeZone } : {}), ...(input.dst ? { dst: input.dst } : {}), ...(input.calendar ? { calendar: input.calendar } : {}) }, context);
    if (fixed.dst.skipped === "reject" || fixed.dst.repeated === "reject") throw new WorkspaceError("invalid_input", "A schedule cannot ask anyone: set dst.skipped to skip or shiftForward and dst.repeated to earlier or later.");
    const rules = await rulesOf(fixed.calendar, context);
    const after = input.after ?? time.now();
    const count = input.count ?? 5;
    const occurrences: FlowScheduleOccurrence[] = [];
    let runs = 0, looked = 0;
    for (const occurrence of planned({ ...fixed, cron: input.cron }, time.toLocal(after, fixed.timeZone), rules)) {
      if (++looked > SEARCH || runs >= count || occurrences.length >= count * 4) break;
      if (occurrence.at && occurrence.at <= after) continue;
      occurrences.push(occurrence);
      if (occurrence.at) runs++;
    }
    const { expired: _expired, ...shown } = fixed;
    return { ...shown, defaults: fixed.defaults.filter((name) => name !== "expired"), tzdb: time.databaseVersion(), occurrences };
  }

  /**
   * A run of a flow on `schedule.after` ended (F3): the next one is planned that long after, if the flow still runs
   * by the same arming and nothing is planned yet. A run that was not started by the schedule changes nothing.
   */
  async function ended(run: DocumentRun) {
    if (!run.event?.startsWith("schedule:")) return;
    await repository.atomically(async (store) => {
      const flow = await store.documentFlow(run.workspace, run.flow, "update");
      const schedule = flow?.schedule;
      if (!flow?.enabled || !schedule || schedule.after === undefined || schedule.next || schedule.revision !== run.revision || run.at < schedule.armedAt) return;
      const at = addDuration(time, run.endedAt ?? epochMilliseconds(time.now()), intervalOf(schedule)!, schedule.timeZone, schedule.dst);
      await wait(store, { ...flow, schedule: { ...schedule, next: occurrenceAt(at, schedule.timeZone) } });
    });
  }

  return { arm, wait, release, reconcile, preview, ended };
}

/** A schedule as a flow's readers see it: what it runs by, and its next occurrence while it is on. */
export function scheduleView(flow: DocumentFlow): FlowSchedule | undefined {
  if (!flow.schedule) return undefined;
  const { armedAt: _armedAt, task: _task, next, ...shown } = flow.schedule;
  return { ...shown, ...(next && flow.enabled ? { next } : {}) };
}
