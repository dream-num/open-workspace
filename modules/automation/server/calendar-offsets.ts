import { createHash } from "node:crypto";
import { flowEvents, type FlowDocument, type FlowFinding } from "@open-workspace/automation-contracts";
import { calendarOffsetOf, onCalendarOffset, type CalendarOffset } from "@open-workspace/automation-contracts/calendar";
import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { instant, isInstant } from "@open-workspace/intl/time";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { AutomationRepository, DocumentFlow } from "./repository.ts";
import type { startRunner } from "./runner.ts";

const SCAN = "automation.calendar.plan", FIRE = "automation.calendar.fire";
const WINDOW = 6 * 3600_000;
const denied = (error: unknown) => isWorkspaceError(error) && ["not_found", "forbidden", "not_enabled", "unauthenticated"].includes(error.code);
const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
interface Occurrence { event: string; calendar: string; recurrenceId: string; start: string; end: string; hidden?: boolean; response?: string; recurring: boolean }
interface Subscription { flow: string; revision: number; activation: string }
interface CalendarChange { id: string; correlationId: string; event?: string }
interface Deadline extends Subscription { event: string; recurrenceId: string; at: number; source?: CalendarChange }

/** Calendar expands recurrence rules, exceptions and local times and applies the caller's current calendar access. */
async function occurrences(registry: CapabilityRegistry, context: ExecutionContext, offset: CalendarOffset, from: number, to: number) {
  const shift = offset.minutes * 60_000;
  try {
    const result = await registry.execute("calendar.event.list", { calendars: [offset.calendar], from: instant(from - shift - 1), to: instant(to - shift + 1) }, context) as { occurrences: Occurrence[] };
    return result.occurrences.filter(row => row.calendar === offset.calendar && !row.hidden && row.response !== "declined").map(row => ({ row, at: Date.parse(row[offset.anchor]) + shift }));
  } catch (error) {
    if (denied(error)) return [];
    throw error;
  }
}

export async function currentDeadline(registry: CapabilityRegistry, context: ExecutionContext, offset: CalendarOffset, target: Pick<Deadline, "at" | "event" | "recurrenceId">) {
  return (await occurrences(registry, context, offset, target.at, target.at)).find(({ row, at }) =>
    at === target.at && row.event === target.event && row.recurrenceId === target.recurrenceId)?.row;
}

interface Options {
  repository: AutomationRepository; registry: CapabilityRegistry; tasks: Tasks; events: Events;
  runner: Pick<ReturnType<typeof startRunner>, "runContext" | "taskContext" | "begin">;
  now(): number; blocked(workspace: string): Promise<readonly string[]>; runsPerDay(workspace: string): Promise<number>;
}
export function calendarOffsets({ repository, registry, events, tasks, runner, now, blocked, runsPerDay }: Options) {
  const actor = (flow: DocumentFlow, correlationId: string, cause = correlationId) => ({ workspace: flow.workspace, actor: flow.enabledBy!, correlationId, event: cause });
  const paused = async (workspace: string) => (await blocked(workspace)).some(module => module === "automation" || module === "calendar");
  const subscription = (flow: DocumentFlow): Subscription => ({ flow: flow.id, revision: flow.activeRevision!, activation: flow.personalActivation! });
  async function active(workspace: string, target: Subscription) {
    const flow = await repository.documentFlow(workspace, target.flow);
    if (!flow?.enabled || !flow.enabledBy || flow.activeRevision !== target.revision || flow.personalActivation !== target.activation || flow.starterEvent !== calendarOccurrenceDue.type) return;
    const revision = await repository.revision(workspace, flow.id, target.revision);
    const offset = revision && calendarOffsetOf(revision.definition);
    if (revision && offset) return { flow, offset, subject: revision.definition.schedule?.on?.one?.with.subject };
  }
  const plan = (flow: DocumentFlow, from: number, cycle: boolean, key: string, source?: CalendarChange) => tasks.enqueue(SCAN, { ...subscription(flow), from, cycle, source }, runner.taskContext(actor(flow, source?.correlationId ?? key, source?.id)), {
    idempotencyKey: digest([flow.id, flow.personalActivation, "plan", key]), ...(cycle && { runAfter: from }), priority: "batch",
  });
  const changes = ["calendar.event.created", "calendar.event.updated", "calendar.event.deleted", "calendar.event.responded", "calendar.calendar.updated", "calendar.calendar.deleted", "calendar.access.changed"];
  events.subscribe({
    name: "automation.calendar-offsets", types: [flowEvents.enabled.type, ...changes],
    async wants(event) {
      if (event.type === flowEvents.enabled.type) return Boolean(event.subject && (await repository.documentFlow(event.workspace, event.subject))?.starterEvent === calendarOccurrenceDue.type);
      return (await repository.startingDocuments(event.workspace, calendarOccurrenceDue.type)).length > 0;
    },
    async handle(event) {
      if (event.type === flowEvents.enabled.type) {
        const flow = event.subject && await repository.documentFlow(event.workspace, event.subject);
        if (flow && flow.enabled && flow.personalActivation && flow.starterEvent === calendarOccurrenceDue.type && await events.position(event.workspace, event.id) === flow.personalActivation)
          await plan(flow, Date.parse(event.time), true, event.id);
        return;
      }
      const data = event.data as { calendar?: string; event?: string };
      const calendar = data.calendar ?? event.subject;
      const sequence = await events.position(event.workspace, event.id);
      for (const flow of await repository.startingDocuments(event.workspace, calendarOccurrenceDue.type)) {
        if (!sequence || !flow.personalActivation || BigInt(sequence) <= BigInt(flow.personalActivation)) continue;
        const current = await active(event.workspace, subscription(flow));
        if (current?.offset.calendar === calendar) await plan(flow, Date.parse(event.time), false, event.id, { id: event.id, correlationId: event.correlationid, event: data.event });
      }
    },
  });
  tasks.define({
    kind: SCAN, queue: "automation", maxAttempts: 8, description: "Plan a bounded window of Calendar occurrence deadlines for one active Flow.",
    async run(input: Subscription & { from: number; cycle: boolean; source?: CalendarChange }, { context }) {
      const current = await active(context.workspace, input);
      if (!current) return;
      const { flow, offset } = current;
      const end = input.from + WINDOW;
      if (input.cycle) await plan(flow, end, true, String(end));
      if (await paused(flow.workspace)) return;
      const reader = runner.runContext(actor(flow, context.correlationId ?? context.requestId));
      for (const { row, at } of await occurrences(registry, reader, offset, input.from, end)) {
        if (at < input.from || at >= end || (input.source?.event && row.event !== input.source.event) || (current.subject && current.subject !== row.event)) continue;
        const key = digest([flow.id, input.activation, row.event, row.recurrenceId, at]);
        await tasks.enqueue(FIRE, { ...subscription(flow), event: row.event, recurrenceId: row.recurrenceId, at, source: input.source }, runner.taskContext(actor(flow, input.source?.correlationId ?? key, input.source?.id)), { idempotencyKey: key, runAfter: at, priority: "batch" });
      }
    },
  });
  tasks.define({
    kind: FIRE, queue: "automation", maxAttempts: 8, description: "Start the subscribed Flow once if the occurrence still has this deadline and the runner still has access.",
    async run(input: Deadline, { context }) {
      const current = await active(context.workspace, input);
      if (!current || await paused(context.workspace)) return;
      const { flow, offset } = current;
      const reader = runner.runContext(actor(flow, context.correlationId ?? context.requestId, input.source?.id));
      const row = await currentDeadline(registry, reader, offset, input);
      if (!row || (offset.minutes < 0 && now() >= Date.parse(row[offset.anchor]))) return;
      const id = digest([flow.workspace, flow.id, row.calendar, row.event, row.recurring ? row.recurrenceId : null]);
      const limit = await runsPerDay(flow.workspace);
      await repository.atomically(async store => {
        const latest = await store.documentFlow(flow.workspace, flow.id, "update");
        if (!latest?.enabled || latest.personalActivation !== input.activation || latest.activeRevision !== input.revision || await store.documentRun(flow.workspace, id)) return;
        const event = await events.publish(reader, calendarOccurrenceDue.type, {
          flow: flow.id, calendar: row.calendar, event: row.event, recurrenceId: row.recurrenceId, start: row.start, end: row.end, at: instant(input.at),
        }, { subject: row.event });
        const loop = Boolean(input.source && await store.documentRanInChain(flow.id, input.source.correlationId, input.source.id));
        await runner.begin(store, latest, { id, workspace: flow.workspace, flow: flow.id, revision: input.revision, actor: flow.enabledBy!, personalActivation: input.activation,
          at: now(), mode: "live", state: "queued", event: event.id, correlationId: event.correlationid, input: [event] }, loop, limit);
      });
    },
  });
  async function verify(context: ExecutionContext, definition: FlowDocument): Promise<FlowFinding[]> {
    if (!onCalendarOffset(definition)) return [];
    const problem = (message: string): FlowFinding[] => [{ code: "calendar_offset", severity: "error", message, fix: "Choose a readable calendar, start or end, and the number of minutes before or after.", pointer: "/schedule/on/one/with" }];
    const offset = calendarOffsetOf(definition);
    if (!offset) return problem("The Calendar offset is incomplete.");
    if (!isInstant(instant(now() - offset.minutes * 60_000)) || !isInstant(instant(now() + WINDOW - offset.minutes * 60_000)))
      return problem("This offset falls outside Calendar's supported dates.");
    const filter = definition.schedule?.on?.one?.with;
    if (filter?.subject === "") return problem("Choose the specific event or explicitly select every event on this calendar.");
    if (filter && (Object.keys(filter).some(key => key !== "type" && key !== "subject") || (filter.subject !== undefined && (typeof filter.subject !== "string" || !filter.subject))))
      return problem("The occurrence filter accepts the starter type and an optional subject containing the event ID.");
    try {
      const calendars = await registry.execute("calendar.calendar.list", {}, context) as { id: string; access: string }[];
      if (calendars.some(entry => entry.id === offset.calendar && entry.access !== "freeBusy")) {
        if (!filter?.subject) return [];
        const event = await registry.execute("calendar.event.get", { event: filter.subject }, context) as { calendar: string; hidden?: boolean };
        if (!event.hidden && event.calendar === offset.calendar) return [];
      }
    } catch (error) { if (!denied(error)) throw error; }
    return problem("The selected calendar or event details are unavailable to the flow runner.");
  }
  return { verify };
}
