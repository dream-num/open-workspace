import { createHash } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { instantSchema } from "@open-workspace/core/localization";
import { epochMilliseconds, instant, type ITimeService } from "@open-workspace/intl/time";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import { subjectOf, type LocalizationResolver } from "@open-workspace/server-core/localization";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { requirePrivateChat } from "./conversation.ts";
import { effectiveWorkingHours, nextWorking } from "./hours.ts";
import { meetingMaterials, type BriefEvent } from "./meeting-materials.ts";
import type { CopilotRepository } from "./repository.ts";
import { QUEUE, type Work } from "./work.ts";

const lightweight = "copilot.lightMeetingPreparation";
const choice = "copilot.prepareMyMeetings", limit = "copilot.allowMeetingPreparation", job = "copilot.meeting.prepare";
export const meetingPrepSettings: ServerConfigDefinition[] = [
  { key: choice, version: 1, type: "boolean", default: false, scopes: ["user"], effect: "live", label: "Prepare my meetings",
    description: "Prepare a private, sourced document thirty minutes before a meeting you organize or attend." },
  { key: lightweight, version: 1, type: "boolean", default: false, scopes: ["user"], effect: "live", label: "Show a short meeting preview",
    description: "Show up to three sourced points in private Chat before a meeting. Create the editable preparation document only when requested." },
  { key: limit, version: 1, type: "boolean", default: true, scopes: ["organization", "group"], narrows: true, effect: "live", label: "Allow personal meeting preparation",
    description: "Allow employees to turn on private preparation documents for their own calendar meetings." },
];
const MINUTE = 60_000, lead = 30 * MINUTE, lookAhead = 2 * 24 * 60 * MINUTE;
type Slot = { event: string; recurrenceId: string; start: string };
interface Occurrence extends Slot { response?: string; hidden?: boolean; time: { kind: string } }
const id = { type: "string", minLength: 1, maxLength: 256 } as const;
const version = { type: "integer", minimum: 0 } as const;
const bool = { type: "boolean" } as const;
const object = (properties: Record<string, object>, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false } as const);
const base = { module: "copilot", version: 1, channels: ["http", "mcp", "cli"], leftOut: { automation: "Only an employee can choose personal meeting preparation or open their private event link." }, execution: "inline", openWorld: false } as const;
const state = object({ enabled: bool, allowed: bool, version, lightweight: bool, formatVersion: version });
const points = { type: "array", maxItems: 3, items: object({ text: { type: "string" }, route: { type: "string" } }) } as const;
const slotSchema = object({ event: id, recurrenceId: id, start: instantSchema });
const keyOf = (context: ExecutionContext, slot: Slot) => "brief-" + createHash("sha256").update(JSON.stringify([context.workspace, context.actor.id, slot.event, slot.recurrenceId, Date.parse(slot.start)])).digest("hex");

export function meetingPreparation(options: { registry: Pick<CapabilityRegistry, "execute" | "check" | "definitions">; repository: CopilotRepository; work: Work;
  configuration: ConfigurationService; time: ITimeService; tasks?: Tasks; documents?: Pick<Documents, "metadata">; events?: Events; origin?: string; localize?: LocalizationResolver }): Capability[] {
  const { registry, work, configuration, repository, tasks, documents, events, time } = options;
  const now = () => epochMilliseconds(time.now());
  async function settings(context: ExecutionContext) {
    const at = placesOf(context.workspace, context.actor.id);
    const [own, format, allowed] = await Promise.all([configuration.stored(choice, "user", at), configuration.stored(lightweight, "user", at), configuration.value<boolean>(limit, at)]);
    return { enabled: own.value === true, allowed: allowed === true, version: own.version, lightweight: format.value === true, formatVersion: format.version };
  }
  function person(context: ExecutionContext) {
    requirePrivateChat(context);
    if (context.delegation) throw new WorkspaceError("forbidden", "Only the employee can choose or read their own meeting preparation.");
  }
  async function active(context: ExecutionContext) {
    const rule = await settings(context);
    return rule.enabled && rule.allowed && !await work.idle(context) ? rule : undefined;
  }
  async function readEvent(context: ExecutionContext, event: string) {
    try { return await registry.execute("calendar.event.get", { event }, context) as BriefEvent; }
    catch (error) { if (!isWorkspaceError(error) || !["forbidden", "not_found", "not_enabled"].includes(error.code)) throw error; }
  }
  function attends(event: BriefEvent, rid: string, who: string) {
    if (event.hidden) return false;
    const guests = [...event.attendees, ...event.occurrences?.find(occurrence => occurrence.recurrenceId === rid)?.attendees ?? []];
    return guests.some(person => person.id === who) || event.createdBy === who && (guests.length > 0 || event.attachments.some(link => link.type === "meet.meeting"));
  }
  const occurrences = async (context: ExecutionContext, from: number, to: number) =>
    (await registry.execute("calendar.event.list", { from: instant(from), to: instant(to) }, context) as { occurrences: Occurrence[] }).occurrences;
  async function current(context: ExecutionContext, slot: Slot) {
    const at = Date.parse(slot.start);
    if (!Number.isFinite(at)) throw new WorkspaceError("invalid_input", "The occurrence needs a start instant.");
    const found = (await occurrences(context, at, at + 1)).find(item => item.event === slot.event && item.recurrenceId === slot.recurrenceId &&
      Date.parse(item.start) === at && !item.hidden && item.response !== "declined" && item.time.kind !== "allDay");
    if (!found) return;
    const event = await readEvent(context, slot.event);
    if (event && attends(event, slot.recurrenceId, context.actor.id)) return event;
  }
  async function scan(context: ExecutionContext, at: number, only?: string) {
    if (!tasks) return;
    const rule = await active(context);
    if (!rule) return;
    context.localization ??= await options.localize?.(subjectOf(context));
    const acting = await work.routineActor(context);
    for (const item of await occurrences(acting, at, at + lookAhead)) {
      if ((only && item.event !== only) || item.hidden || item.response === "declined" || item.time.kind === "allDay" || Date.parse(item.start) <= at) continue;
      const event = await readEvent(acting, item.event);
      if (!event || !attends(event, item.recurrenceId, context.actor.id)) continue;
      const slot: Slot = { event: item.event, recurrenceId: item.recurrenceId, start: item.start };
      const key = keyOf(context, slot);
      if (!await repository.activity(context.workspace, key)) await tasks.enqueue(job, slot, context, { priority: "batch",
        runAfter: Math.max(at, Date.parse(item.start) - lead), idempotencyKey: key + ":" + item.start + ":" + rule.version });
    }
  }
  work.routine({ id: "meetingPreparation", due: async context => Boolean(tasks && (await settings(context)).enabled), run: (context, at) => scan(context, at) });
  // A newly invited employee can have a meeting before their next hourly wake.
  if (tasks) events?.subscribe({ name: "copilot.personal-meeting-briefs", types: ["calendar.event.created", "calendar.event.updated", "calendar.event.responded"],
    async handle(change) {
      if (change.module !== "calendar" || change.actorkind !== "person") return;
      const id = (change.data as { event: string }).event;
      const contextFor = (person: string): ExecutionContext => ({ workspace: change.workspace, actor: { kind: "person", id: person, name: person },
        channel: "automation", scopes: ["read", "write"], requestId: change.id });
      const event = await readEvent(contextFor(change.actorid), id);
      if (!event || event.hidden) return;
      const people = new Set([event.createdBy, ...event.attendees.map(person => person.id), ...(event.occurrences ?? []).flatMap(extra => extra.attendees.map(person => person.id))]);
      for (const person of people) if (await repository.agent(change.workspace, person)) await scan(contextFor(person), now(), id);
    } });
  tasks?.define({ kind: job, queue: QUEUE, maxAttempts: 8, description: "Prepare the attendee's private document with current calendar and source access.",
    async run(slot: Slot, run) {
      const { context } = run, key = keyOf(context, slot);
      const rule = await active(context);
      if (await repository.activity(context.workspace, key) || now() >= Date.parse(slot.start) || !rule) return;
      context.localization = await options.localize?.(subjectOf(context)) ?? context.localization;
      const at = now(), opening = nextWorking(await effectiveWorkingHours(registry, context, at, true), at, time, Date.parse(slot.start));
      if (opening === undefined) return;
      if (opening > at) throw new RetryLater("Meeting preparation waits for the employee's working hours.", opening - at);
      const acting = await work.routineActor(context), event = await current(acting, slot);
      if (!event) return;
      const deliverPreview = () => work.record(context, { capability: "copilot.meetingprep.get", effect: "none", outcome: "done",
        source: { kind: "event", name: "calendar.event.created", id: slot.event }, notice: { preparation: slot } }, { task: key, firstHour: false });
      if (rule.lightweight) { await deliverPreview(); return; }
      let file = (run.checkpoint as { file?: string } | undefined)?.file;
      if (!file) {
        const { points: _points, ...draft } = await meetingMaterials(options, acting, event, slot.start);
        run.signal.throwIfAborted();
        const latest = await active(context);
        if (now() >= Date.parse(slot.start) || !latest || !await current(acting, slot)) return;
        if (latest.lightweight) { await deliverPreview(); return; }
        const made = await registry.execute("office.document.create", draft, { ...acting, idempotencyKey: key }) as { id: string };
        file = made.id;
        await run.saveCheckpoint({ file });
      }
      await work.record(context, { capability: "office.document.create", effect: "write", outcome: "done", title: event.title,
        output: { id: file }, resource: { workspace: context.workspace, type: "drive.file", id: file }, source: { kind: "event", name: "calendar.event.created", id: slot.event },
        notice: { report: file } }, { task: key, firstHour: false });
    } });
  async function preview(context: ExecutionContext, slot: Slot) {
    const key = keyOf(context, slot);
    const receipt = await repository.activity(context.workspace, key);
    if (receipt?.person !== context.actor.id || receipt.capability !== "copilot.meetingprep.get" || !await active(context)) return;
    const acting = await work.routineActor(context), event = await current(acting, slot);
    if (!event) return;
    return { key, acting, event };
  }
  async function ownFile(context: ExecutionContext, id?: string) {
    if (!id) return;
    const file = await documents?.metadata?.(callerOf(context), id);
    return file?.mine ? file.id : undefined;
  }
  return [
    { definition: { ...base, id: "copilot.meetingprep.format", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "copilot.agent" }], description: "Choose a three-point preview in private Chat or an automatic editable document for your enabled meeting preparation.",
      input: object({ lightweight: bool, expectedVersion: version }), output: state },
      async run(input, context) {
        person(context);
        await configuration.change(lightweight, "user", placesOf(context.workspace, context.actor.id), { value: input.lightweight === true, expectedVersion: Number(input.expectedVersion), actor: context.actor.id }, context);
        return settings(context);
      } },
    { definition: { ...base, id: "copilot.meetingprep.expand", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["read", "write"] },
      acts: [{ act: "read", resource: "calendar.event", target: "event" }, { act: "create", resource: "drive.file" }],
      description: "Expand a current private meeting preview into one editable personal document using sources you and your secretary can still read.", input: slotSchema, output: object({ file: id }) },
      async run(input, context) {
        person(context);
        const slot = input as Slot, ready = await preview(context, slot);
        if (!ready) throw new WorkspaceError("not_found", "This meeting preview is unavailable.");
        const receipt = ready.key + "-expanded";
        const previous = await repository.activity(context.workspace, receipt);
        if (previous) {
          const file = await ownFile(context, previous.resource?.id);
          if (!file) throw new WorkspaceError("not_found", "The previously created document is unavailable.");
          return { file };
        }
        const { points: _points, ...draft } = await meetingMaterials(options, ready.acting, ready.event, slot.start);
        if (!await current(ready.acting, slot) || !await active(context)) throw new WorkspaceError("conflict", "The meeting changed. Reopen its preparation.");
        const file = await registry.execute("office.document.create", draft, { ...ready.acting, idempotencyKey: receipt }) as { id: string };
        await work.record(context, { capability: "office.document.create", effect: "write", outcome: "done", source: { kind: "conversation" },
          output: file, resource: { workspace: context.workspace, type: "drive.file", id: file.id } }, { task: receipt, firstHour: false });
        return { file: file.id };
      } },
    { definition: { ...base, id: "copilot.meetingprep.settings", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "copilot.agent" }], description: "Read your personal meeting preparation choice, its revision and the effective organization or group limit.", input: object({}), output: state },
      run: (_, context) => { person(context); return settings(context); } },
    { definition: { ...base, id: "copilot.meetingprep.configure", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "copilot.agent" }], description: "Choose whether your agent prepares a private sourced document before your meetings. Starts off for every employee.",
      input: object({ enabled: bool, expectedVersion: version }), output: state },
      async run(input, context) {
        person(context);
        const previous = await settings(context);
        if (input.enabled && !previous.allowed) throw new WorkspaceError("forbidden", "Meeting preparation was disabled by an administrator.");
        await configuration.change(choice, "user", placesOf(context.workspace, context.actor.id), { value: input.enabled === true, expectedVersion: Number(input.expectedVersion), actor: context.actor.id }, context);
        if (input.enabled) await scan(context, now());
        return settings(context);
      } },
    { definition: { ...base, id: "copilot.meetingprep.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "copilot.agent" }],
      description: "Open the private preparation document for your own event occurrence, if your agent has prepared it.", input: slotSchema, output: object({ file: id, points }, []) },
      async run(input, context) {
        person(context);
        const slot = input as Slot, record = await repository.activity(context.workspace, keyOf(context, slot));
        if (record?.person !== context.actor.id) return {};
        if (record.resource?.type === "drive.file") {
          if (!await current(context, slot)) return {};
          const file = await ownFile(context, record.resource.id);
          return file ? { file } : {};
        }
        const ready = await preview(context, slot);
        if (!ready) return {};
        const materials = await meetingMaterials(options, ready.acting, ready.event, slot.start);
        const expanded = await repository.activity(context.workspace, ready.key + "-expanded");
        const file = await ownFile(context, expanded?.resource?.id);
        return { points: materials.points, ...(file && { file }) };
      } },
  ];
}
