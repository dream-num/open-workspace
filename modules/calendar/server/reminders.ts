import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { localizationPreferencesChanged, type LocalizationPreferencesChanged } from "@open-workspace/core/localization-settings";
import { expandSeries, type EventOccurrence } from "@open-workspace/intl/recurrence";
import { epochMilliseconds, instant, type ITimeService } from "@open-workspace/intl/time";
import type { Events } from "@open-workspace/server-core/events";
import type { LocalizationResolver } from "@open-workspace/server-core/localization";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { hidesDetails, type CalendarAccess } from "./access.ts";
import { calendarEvents } from "./definitions.ts";
import type { CalendarRepository, EventRecord, EventReminder } from "./repository.ts";

const PLAN = "calendar.reminder.plan", SEND = "calendar.reminder.send";
const WINDOW = 6 * 3_600_000;
const END = "9999-01-01T00:00:00.000Z";
type Saved = { event: string; selection: string };
type Planning = Saved & { from: number; changed?: true };
type Delivery = Saved & { recurrenceId: string; start: string };

export function eventReminders(deps: {
  repository: CalendarRepository; tasks: Tasks; events: Events; notifications: Notifications; time: ITimeService;
  access: CalendarAccess; resolve?: LocalizationResolver; enabled(workspace: string): Promise<boolean>;
  attendingAvailability?: (context: ExecutionContext, meeting?: string) => Promise<{
    available: boolean;
    adminEnabled: boolean;
    modelConfigured: boolean;
    agentName?: string;
  }>;
}) {
  const { repository, tasks, events, notifications, time, access } = deps;
  const available = async (workspace: string) => await notifications.available?.(workspace) ?? true;
  const now = () => epochMilliseconds(time.now());
  const reader = (workspace: string, person: string, requestId: string): ExecutionContext =>
    ({ workspace, actor: { kind: "person", id: person, name: person }, scopes: ["read"], channel: "automation", requestId });
  const plan = (context: ExecutionContext, event: string, pref: EventReminder, source: string, after?: number) => {
    const at = after ?? now();
    return tasks.enqueue(PLAN, { event, selection: pref.selection, from: at, ...(after === undefined && { changed: true }) }, reader(context.workspace, pref.person, source),
      { idempotencyKey: JSON.stringify([PLAN, event, pref.selection, source]), runAfter: at, priority: "batch" });
  };

  async function save(store: CalendarRepository, context: ExecutionContext, event: string, minutes: number | null) {
    if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Only a person can choose their own Calendar reminder.");
    const previous = await store.reminder(context.workspace, event, context.actor.id);
    if ((previous?.minutes ?? null) === minutes) return;
    const changed = (change: "enabled" | "updated" | "disabled") => events.publish(context, calendarEvents.reminderChanged.type, { event, change }, { subject: context.actor.id });
    if (minutes === null) {
      await store.removeReminder(context.workspace, event, context.actor.id);
      await changed("disabled");
      return;
    }
    if (!await available(context.workspace)) throw new WorkspaceError("not_enabled", "Notifications are turned off in this workspace.");
    const pref = { person: context.actor.id, minutes, selection: randomUUID() };
    await store.saveReminder(context.workspace, event, pref);
    await plan(context, event, pref, pref.selection);
    await changed(previous ? "updated" : "enabled");
  }
  async function current(context: ExecutionContext, input: Saved) {
    if (!await deps.enabled(context.workspace) || !await available(context.workspace)) return;
    const pref = await repository.reminder(context.workspace, input.event, context.actor.id);
    if (!pref || pref.selection !== input.selection) return;
    const record = await repository.event(context.workspace, input.event);
    if (!record) return;
    const eligible = await audience(context, record);
    if (!eligible) return;
    const zone = (await deps.resolve?.({ workspace: context.workspace, user: pref.person }))?.timeZone ?? "UTC";
    return { record, pref, zone, eligible };
  }
  async function audience(context: ExecutionContext, record: EventRecord) {
    const person = context.actor.id;
    const reach = await access.event(context, record);
    if (!reach.level || reach.level === "freeBusy" || hidesDetails(record, reach, person)) return;
    return (row: EventOccurrence) => {
      if (reach.invited && !record.attendees.includes(person) && !record.occurrences?.some(o => o.recurrenceId === row.recurrenceId && o.attendees.includes(person))) return false;
      const responses = record.responses?.filter(r => r.person === person);
      return (responses?.find(r => r.recurrenceId === row.recurrenceId) ?? responses?.find(r => !r.recurrenceId))?.response !== "declined";
    };
  }
  const occurrences = (record: EventRecord, zone: string, from: number, to: string, limit: number) => {
    const range = { viewerZone: zone, from: instant(from), to, limit };
    try { return expandSeries(time, record.series, range); } catch (error) {
      if (!(error instanceof WorkspaceError) || !record.series.recurrence) throw error;
      const { recurrence: _unsupported, ...first } = record.series;
      return expandSeries(time, first, range);
    }
  };
  tasks.defineQueue({ name: "calendar.reminders", concurrency: 2, timeoutMs: 30_000, maxWaiting: 100_000, maxWaitingPerOrganization: 20_000, organizationShare: 2 });
  tasks.define({ kind: PLAN, queue: "calendar.reminders", description: "Schedule this person's reminders for upcoming occurrences of one readable event.",
    async run(input: Planning, { context }) {
      const active = await current(context, input);
      if (!active) return;
      const { record, pref, zone, eligible } = active;
      const start = now(), lead = pref.minutes * 60_000;
      // Advance by reminder deadlines. A long lead on a minutely series must not enqueue a week of overdue jobs.
      const series = record.series.recurrence || record.series.rdates?.length;
      const from = series ? Math.max(start, input.from + lead) : start;
      const end = Math.max(from + 1, start + lead + WINDOW);
      const due = occurrences(record, zone, from, instant(end), 1000).filter(row => epochMilliseconds(row.start) >= from && eligible(row));
      if (input.changed && from > start) {
        // A freshly moved occurrence or new selection may already be inside the lead. Only its nearest upcoming occurrence needs an immediate notice.
        const imminent = occurrences(record, zone, start, instant(from), 1000).find(row => epochMilliseconds(row.start) >= start && eligible(row));
        if (imminent) due.unshift(imminent);
      }
      for (const row of due) {
        const at = epochMilliseconds(row.start);
        const job: Delivery = { event: input.event, selection: input.selection, recurrenceId: row.recurrenceId, start: row.start };
        await tasks.enqueue(SEND, job, context, { idempotencyKey: JSON.stringify([SEND, input.selection, record.version, row.recurrenceId, row.start]), runAfter: Math.max(start, at - lead), priority: "batch" });
      }
      if (record.lastAt !== null && record.lastAt <= end) return;
      // A single sparse or finite series sleeps directly until its next planning window, or finishes.
      const [next] = occurrences(record, zone, end, END, 1 + (record.series.overrides?.length ?? 0));
      if (next) {
        const after = Math.max(end - lead, epochMilliseconds(next.start) - lead);
        await plan(context, record.id, pref, String(after), after);
      }
    },
  });
  tasks.define({ kind: SEND, queue: "calendar.reminders", description: "Notify one person only while their event still starts at this time and their private reminder is enabled.",
    async run(input: Delivery, { context }) {
      const active = await current(context, input);
      if (!active) return;
      const { record, pref, zone, eligible } = active;
      const at = epochMilliseconds(input.start);
      const row = occurrences(record, zone, at, instant(at + 1), 1000).find(o => o.recurrenceId === input.recurrenceId && o.start === input.start);
      if (!row || !eligible(row) || now() < at - pref.minutes * 60_000 || now() > at + (pref.minutes ? 0 : 60_000)) return;
      // Evaluate the strict dual gate (admin enabled + AI model configured) outside the Calendar DB transaction (ADR 0117).
      const linkedMeeting = record.attachments.find((item) => item.type === "meet.meeting");
      const recipientContext: ExecutionContext = {
        ...context,
        actor: { kind: "person", id: pref.person, name: pref.person },
        channel: "automation",
      };
      const existingResponse = (record.responses ?? []).find(
        (entry) => entry.person === pref.person && (entry.recurrenceId ?? "") === (row.recurrenceId ?? ""),
      )?.response;
      const canOfferAgentAttend =
        Boolean(deps.attendingAvailability)
        && existingResponse !== "agent"
        && (Boolean(linkedMeeting) || record.attendees.length > 0);
      const agentCheck = canOfferAgentAttend
        ? await deps.attendingAvailability!(recipientContext, linkedMeeting?.id).catch(() => undefined)
        : undefined;
      const commit = repository.deliverAtomically ?? repository.atomically;
      await commit(async store => {
        const fresh = await store.event(context.workspace, record.id, "update");
        if (fresh?.version !== record.version || (await store.reminder(context.workspace, record.id, pref.person))?.selection !== pref.selection) return;
        const recheck = () => audience(context, fresh);
        const allowed = access.authorization?.withTransactionReads ? await access.authorization.withTransactionReads(recheck) : await recheck();
        if (!allowed?.(row)) return;
        const date = time.toLocal(row.start, zone).slice(0, 10);
        const sendAgentActions = agentCheck?.available && agentCheck.agentName
          ? [{
              id: "send-agent",
              label: `Send ${agentCheck.agentName} to attend`,
              capability: "calendar.event.respond",
              input: {
                event: record.id,
                ...(row.recurrenceId ? { recurrenceId: row.recurrenceId } : {}),
                response: "agent",
              },
              fingerprint: `calendar-reminder-agent:${record.id}:${row.recurrenceId}:${pref.person}`,
              primary: true,
              style: "tonal" as const,
            }]
          : undefined;
        await notifications.notify(context, { recipients: [pref.person], includeActor: true, app: "calendar", category: "reminder",
          key: JSON.stringify(["calendar.reminder", record.id, pref.person, row.recurrenceId, row.start]),
          title: { id: "calendar.reminder.title", params: { title: record.title, named: record.title ? "yes" : "no" } },
          body: { id: "calendar.reminder.when", params: { start: { instant: row.start, style: row.time.kind === "allDay" ? "date" : "dateTime", timeZone: zone }, allDay: row.time.kind === "allDay" ? "yes" : "no" } },
          link: "/#/calendar/day/" + date, resource: { type: "calendar.event", id: record.id },
          ...(sendAgentActions ? {
            attention: {
              kind: "calendar.reminder",
              actions: sendAgentActions,
              requiresDetailReview: false,
            },
          } : {}),
        });
      });
    },
  });
  events.subscribe({ name: "calendar.personal-reminders", types: ["calendar.event.created", "calendar.event.updated", "calendar.event.responded"],
    async handle(event) {
      const id = (event.data as { event?: string }).event;
      if (!id) return;
      for (const pref of await repository.reminders(event.workspace, id)) await plan(reader(event.workspace, pref.person, event.id), id, pref, event.id);
    },
  });
  if (deps.resolve) events.subscribe({ name: "calendar.reminder-timezone", types: [localizationPreferencesChanged.type],
    async handle(event) {
      const { scope, versions } = event.data as LocalizationPreferencesChanged;
      if (versions.timeZone === undefined) return;
      const person = scope === "user" ? event.actorid : undefined;
      for (const id of await repository.reminderEvents(event.workspace, person)) {
        const record = await repository.event(event.workspace, id);
        if (!record) continue;
        const times = [record.series.time, ...(record.series.overrides ?? []).map(override => override.time)];
        if (!times.some(time => time?.kind === "floating" || time?.kind === "allDay")) continue;
        for (const pref of await repository.reminders(event.workspace, id)) {
          if (person === undefined || person === pref.person) await plan(reader(event.workspace, pref.person, event.id), id, pref, event.id);
        }
      }
    },
  });
  return { save, available };
}
