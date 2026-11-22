import { randomUUID } from "node:crypto";
import {
  atLeastAccess, DEFAULT_CALENDAR_COLOR, occurrenceId,
  type AccessLevel, type Attachment, type Attendee, type CalendarEvent, type CalendarSummary, type EditScope, type FreeBusy, type OrganizationAccess, type Recurrence, type Response,
} from "@open-workspace/calendar-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { SYSTEM_ACTOR } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { DstPolicy, TimeZoneId } from "@open-workspace/core/localization";
import { addDays, addMinutesToLocal, daysBetween, minutesBetweenLocal } from "@open-workspace/intl/days";
import { expand, formatRule, parseRule } from "@open-workspace/intl/recurrence";
import { time } from "@open-workspace/intl/time";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { CalendarAccess } from "./access.ts";
import { parseIcs, writeIcs } from "./ics.ts";
import { OPEN_END, type CalendarRepository, type StoredCalendar, type StoredEvent } from "./repository.ts";
import { at, countBefore, instantOf, isOccurrence, occurrences, rulesVersion, span, startOfOccurrenceId, untilBefore, windowOf } from "./times.ts";

/*
 * What the calendar does, once for every way in (L1, COM-07): the page, programs over HTTP and MCP, the command
 * line and flows all call these through the capabilities. Each change is kept with its event in one transaction.
 */

/** RFC 5545's reading of a local time the clocks skip or pass twice, kept with an event whose start had no doubt. */
const ICALENDAR_DST: DstPolicy = { skipped: "shiftForward", repeated: "earlier" };
const MAX_EVENTS = 2500;
const MAX_PEOPLE = 50;

export interface CalendarOptions {
  repository: CalendarRepository;
  access: CalendarAccess;
  events?: Events;
  memberships?: Memberships;
  /** What the members of a new person's calendar see of it, and how long a new event lasts, as the organization set them. */
  settings(context: ExecutionContext): Promise<{ organizationAccess: OrganizationAccess; defaultEventMinutes: number }>;
  now?(): number;
}

export interface EventInput {
  calendar?: string;
  title?: string;
  description?: string;
  location?: string;
  allDay?: boolean;
  start?: string;
  end?: string;
  timeZone?: string;
  recurrence?: Recurrence | null;
  attendees?: string[];
  attachments?: Attachment[];
  transparency?: "busy" | "free";
  visibility?: "default" | "public" | "private";
  color?: string | null;
  dst?: DstPolicy;
}

export type CalendarService = ReturnType<typeof calendarService>;

export function calendarService(options: CalendarOptions) {
  const { repository, access } = options;
  const now = options.now ?? Date.now;
  const iso = (milliseconds: number) => new Date(milliseconds).toISOString();
  const zoneOf = (context: ExecutionContext) => context.localization?.timeZone ?? "UTC";
  const publish = async (context: ExecutionContext, type: string, data: Record<string, unknown>, subject?: string) => {
    await options.events?.publish(context, type, data, subject ? { subject } : {});
  };

  async function calendarOf(context: ExecutionContext, id: string) {
    const found = await repository.calendar(context.workspace, id);
    if (!found) throw new WorkspaceError("not_found", "There is no such calendar, or it has not been shared with you.");
    return found;
  }

  /** A person's first calendar, made when it is first needed, named after them, in their zone when it is theirs. */
  async function primaryOf(context: ExecutionContext, person: { id: string; name: string }): Promise<StoredCalendar> {
    const owned = await repository.owned(context.workspace, person.id);
    const found = owned.find((calendar) => calendar.primary);
    if (found) return found;
    const { organizationAccess } = await options.settings(context);
    const calendar: StoredCalendar = {
      id: randomUUID(), workspace: context.workspace, owner: person, name: person.name, color: DEFAULT_CALENDAR_COLOR,
      timeZone: person.id === context.actor.id ? zoneOf(context) : "UTC", primary: true, organizationAccess, version: 1, createdAt: now(),
    };
    try {
      await repository.atomically(async (store) => {
        await store.putCalendar(calendar);
        await store.putListEntry({ workspace: context.workspace, user: person.id, calendar: calendar.id, shown: true, addedAt: now() });
        await publish(context, "calendar.calendar.created", { calendar: calendar.id, owner: person.id, primary: true }, calendar.id);
      });
      return calendar;
    } catch (error) {
      // Made at the same moment by another request: theirs is the one.
      const again = (await repository.owned(context.workspace, person.id)).find((entry) => entry.primary);
      if (again) return again;
      throw error;
    }
  }

  async function summaries(context: ExecutionContext, calendars: StoredCalendar[]): Promise<CalendarSummary[]> {
    const [levels, list] = await Promise.all([access.levels(context, calendars), repository.list(context.workspace, context.actor.id)]);
    return calendars.filter((calendar) => levels.get(calendar.id) !== "none").map((calendar) => {
      const entry = list.find((found) => found.calendar === calendar.id);
      return {
        id: calendar.id, name: calendar.name, ...(calendar.description ? { description: calendar.description } : {}), color: entry?.color ?? calendar.color,
        timeZone: calendar.timeZone, owner: calendar.owner, primary: calendar.primary, access: levels.get(calendar.id)!, organizationAccess: calendar.organizationAccess,
        shown: entry?.shown ?? true, version: calendar.version,
      };
    });
  }

  /** The calendars in the caller's list: their own, those they added, and those shared with them. */
  async function myCalendars(context: ExecutionContext) {
    const primary = await primaryOf(context, { id: context.actor.id, name: context.actor.name });
    const [owned, list, shared] = await Promise.all([
      repository.owned(context.workspace, context.actor.id), repository.list(context.workspace, context.actor.id), access.sharedWithMe(context),
    ]);
    const others = [...new Set([...list.map((entry) => entry.calendar), ...shared])].filter((id) => !owned.some((calendar) => calendar.id === id));
    return { primary, calendars: [...owned, ...await repository.calendars(context.workspace, others)] };
  }

  async function people(context: ExecutionContext, ids: string[]): Promise<{ id: string; name: string; email?: string }[]> {
    const unique = [...new Set(ids)];
    if (!options.memberships) return unique.map((id) => ({ id, name: id === context.actor.id ? context.actor.name : id }));
    const found = await options.memberships.people(context.workspace, unique);
    const missing = unique.filter((id) => !found.some((person) => person.id === id));
    if (missing.length) throw new WorkspaceError("invalid_input", `Guests come from the organization's members: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not one.`);
    return unique.map((id) => found.find((person) => person.id === id)!).map(({ id, name, email }) => ({ id, name, ...(email ? { email } : {}) }));
  }

  function wire(event: StoredEvent, level: AccessLevel, user: string): CalendarEvent {
    const attendee = event.attendees.find((entry) => entry.id === user);
    const canEdit = atLeastAccess(level, "edit");
    const restricted = event.visibility === "private" && !canEdit && !attendee;
    const {
      workspace: _workspace, rangeStart: _start, rangeEnd: _end, createdBy: _by, status: _status, createdAt, updatedAt,
      description, location, attendees, attachments, ...rest
    } = event;
    return {
      ...rest, title: restricted ? "" : event.title,
      ...(!restricted && description ? { description } : {}), ...(!restricted && location ? { location } : {}),
      attendees: restricted ? [] : attendees, attachments: restricted ? [] : attachments,
      ...(restricted ? { restricted: true as const } : {}), canEdit, ...(attendee ? { myResponse: attendee.response } : {}),
      createdAt: iso(createdAt), updatedAt: iso(updatedAt),
    };
  }

  /** A time as the event will keep it: dates when all day, a local time in a zone resolved by a policy otherwise. */
  async function timing(context: ExecutionContext, input: EventInput, calendar: StoredCalendar, before?: StoredEvent) {
    const start = input.start ?? before?.start;
    if (!start) throw new WorkspaceError("invalid_input", "An event needs a start: a date such as 2026-11-20 when all day, or a local date and time such as 2026-11-20T09:00.");
    const allDay = input.allDay ?? (input.start !== undefined ? /^\d{4}-\d{2}-\d{2}$/.test(input.start) : before!.allDay);
    if (allDay) {
      const first = time.plainDate(start.slice(0, 10));
      const keepLength = before?.allDay && input.end === undefined && input.start !== undefined;
      const end = input.end !== undefined ? time.plainDate(input.end.slice(0, 10))
        : keepLength ? addDays(first, daysBetween(before!.start, before!.end))
        : before?.allDay ? before.end : addDays(first, 1);
      if (end <= first) throw new WorkspaceError("invalid_input", "An all-day event ends on a later day than it starts: its end is the day after its last day.");
      return { allDay: true, start: first, end, dst: input.dst ?? before?.dst ?? ICALENDAR_DST } as const;
    }
    const zone = time.zone(input.timeZone ?? (before && !before.allDay ? before.timeZone! : context.localization?.timeZone ?? calendar.timeZone));
    const local = time.localDateTime(start.length === 10 ? `${start}T09:00` : start);
    const minutes = before && !before.allDay ? minutesBetweenLocal(before.start, before.end) : (await options.settings(context)).defaultEventMinutes;
    const end = input.end !== undefined ? time.localDateTime(input.end) : addMinutesToLocal(local, minutes);
    // A person is asked which time they mean; the choice is kept with the event (GLB-030).
    const ask = (value: string) => {
      const resolution = time.resolve(value, zone, input.dst);
      if (resolution.kind !== "exact" && !resolution.instant) {
        time.toInstant(value, zone, input.dst ?? { skipped: "reject", repeated: "reject" });
      }
      return resolution;
    };
    const first = ask(local);
    const last = ask(end);
    const dst = input.dst ?? before?.dst ?? ICALENDAR_DST;
    const startInstant = first.instant ?? instantOf(local, zone, dst);
    const endInstant = last.instant ?? instantOf(end, zone, dst);
    if (time.epochMilliseconds(endInstant) <= time.epochMilliseconds(startInstant)) throw new WorkspaceError("invalid_input", "An event ends after it starts.");
    return { allDay: false, start: local, end, timeZone: zone, startInstant, endInstant, dst } as const;
  }

  function recurrenceOf(value: Recurrence | null | undefined, start: string, allDay: boolean, zone?: TimeZoneId): Recurrence | undefined {
    if (!value) return undefined;
    const rule = formatRule(parseRule(value.rule));
    const same = (text: string) => allDay ? time.plainDate(text.slice(0, 10)) : time.localDateTime(text);
    const recurrence: Recurrence = { rule, ...(value.exdates?.length ? { exdates: value.exdates.map(same) } : {}), ...(value.rdates?.length ? { rdates: value.rdates.map(same) } : {}) };
    // Read once, so that a start of the wrong kind or a rule that never stops reading is refused now.
    expand({ start, rules: [rule], exdates: recurrence.exdates, rdates: recurrence.rdates }, { to: allDay ? addDays(start.slice(0, 10), 2) : addMinutesToLocal(start, 2880), timeZone: zone, limit: 2 });
    return recurrence;
  }

  async function attendeesOf(context: ExecutionContext, ids: string[] | undefined, organizer: { id: string; name: string }, before: Attendee[] = []): Promise<Attendee[]> {
    if (ids === undefined) return before;
    const guests = ids.filter((id) => id !== organizer.id);
    if (!guests.length) return [];
    if (guests.length > 200) throw new WorkspaceError("invalid_input", "An event has at most 200 guests.");
    const found = await people(context, [organizer.id, ...guests]);
    return found.map((person) => {
      const kept = before.find((entry) => entry.id === person.id);
      return { ...person, response: kept?.response ?? (person.id === organizer.id ? "accepted" : "needsAction"), ...(person.id === organizer.id ? { organizer: true } : {}) } as Attendee;
    });
  }

  function attachmentsOf(value: Attachment[] | undefined, before: Attachment[] = []): Attachment[] {
    if (value === undefined) return before;
    if (value.length > 25) throw new WorkspaceError("invalid_input", "An event has at most 25 attachments.");
    // Attaching names a file; it gives nobody access to it (COM-07, AT-36).
    return value.map(({ id, name }) => ({ type: "drive.file", id, name }));
  }

  const stamp = (event: Omit<StoredEvent, "rangeStart" | "rangeEnd">): StoredEvent => {
    const made = { ...event, timeZoneRules: event.allDay ? undefined : rulesVersion() } as StoredEvent;
    if (made.allDay) { delete made.timeZoneRules; delete made.timeZone; delete made.startInstant; delete made.endInstant; }
    return { ...made, ...span(made) };
  };
  const conflict = () => new WorkspaceError("conflict", "Someone changed this event after you opened it. Open it again to see their change.");

  /** An event by id, an occurrence of a series included, with what the caller may do with it. */
  async function found(context: ExecutionContext, id: string) {
    let event = await repository.event(context.workspace, id);
    let series: StoredEvent | undefined;
    if (event?.seriesId) series = await repository.event(context.workspace, event.seriesId);
    if (!event) {
      const cut = id.lastIndexOf("_");
      series = cut > 0 ? await repository.event(context.workspace, id.slice(0, cut)) : undefined;
      const start = series?.recurrence && startOfOccurrenceId(series, id.slice(cut + 1));
      if (!series || !start || !isOccurrence(series, start)) throw new WorkspaceError("not_found", "There is no such event, or you have not been invited to it.");
      event = { ...series, ...at(series, start), id: occurrenceId(series.id, start), seriesId: series.id, recurrenceId: start };
      delete event.recurrence;
    }
    const calendar = await calendarOf(context, event.calendar);
    const level = await access.level(context, calendar);
    const guest = (series ?? event).attendees.some((attendee) => attendee.id === context.actor.id) || event.attendees.some((attendee) => attendee.id === context.actor.id);
    if (!atLeastAccess(level, "details") && !guest) {
      if (level === "freeBusy") throw new WorkspaceError("forbidden", "You can see only when this calendar is busy, not its events.");
      throw new WorkspaceError("not_found", "There is no such event, or you have not been invited to it.");
    }
    return { event, series, calendar, level };
  }

  async function listEvents(context: ExecutionContext, input: { calendars?: string[]; from: string; to: string; timeZone?: string; query?: string }) {
    const viewer = time.zone(input.timeZone ?? zoneOf(context));
    const window = windowOf(input.from, input.to, viewer);
    const mine = await myCalendars(context);
    const asked = input.calendars ?? await (async () => {
      const list = await repository.list(context.workspace, context.actor.id);
      return mine.calendars.filter((calendar) => list.find((entry) => entry.calendar === calendar.id)?.shown ?? true).map((calendar) => calendar.id);
    })();
    const calendars = await repository.calendars(context.workspace, [...new Set(asked)]);
    if (calendars.length !== new Set(asked).size) throw new WorkspaceError("not_found", "There is no such calendar, or it has not been shared with you.");
    const levels = new Map<string, AccessLevel>();
    for (const calendar of calendars) levels.set(calendar.id, await access.require(context, calendar, "details"));
    const from = time.epochMilliseconds(window.from);
    const to = time.epochMilliseconds(window.to);
    const rows = calendars.length ? await repository.events(context.workspace, calendars.map((calendar) => calendar.id), from, to) : [];
    // Invitations are shown in the guest's own first calendar.
    if (asked.includes(mine.primary.id)) {
      const known = new Set(rows.map((row) => row.id));
      for (const row of await repository.invited(context.workspace, context.actor.id, from, to)) if (!known.has(row.id)) rows.push(row);
    }
    const otherLevels = await access.levels(context, await repository.calendars(context.workspace, [...new Set(rows.map((row) => row.calendar).filter((id) => !levels.has(id)))]));
    const out: CalendarEvent[] = [];
    const query = input.query?.trim().toLocaleLowerCase();
    for (const row of rows.filter((entry) => !entry.seriesId)) {
      const overrides = rows.filter((entry) => entry.seriesId === row.id);
      for (const occurrence of occurrences(row, overrides, window)) {
        const level = levels.get(occurrence.calendar) ?? otherLevels.get(occurrence.calendar) ?? "none";
        const shown = wire(occurrence, level, context.actor.id);
        if (query && ![shown.title, shown.description, shown.location].some((text) => text?.toLocaleLowerCase().includes(query))) continue;
        out.push(shown);
      }
    }
    const key = (event: CalendarEvent) => event.allDay ? `${event.start}T00:00:00` : time.toLocal(event.startInstant!, viewer);
    return out.sort((left, right) => key(left).localeCompare(key(right)) || Number(right.allDay) - Number(left.allDay) || left.id.localeCompare(right.id)).slice(0, MAX_EVENTS);
  }

  async function createEvent(context: ExecutionContext, input: EventInput) {
    const calendar = input.calendar ? await calendarOf(context, input.calendar) : await primaryOf(context, { id: context.actor.id, name: context.actor.name });
    await access.require(context, calendar, "edit");
    const when = await timing(context, input, calendar);
    const id = randomUUID();
    const organizer = calendar.owner;
    const event = stamp({
      id, workspace: context.workspace, calendar: calendar.id, title: (input.title ?? "").trim(),
      ...(input.description ? { description: input.description } : {}), ...(input.location ? { location: input.location } : {}), ...when,
      ...(input.recurrence ? { recurrence: recurrenceOf(input.recurrence, when.start, when.allDay, when.allDay ? undefined : when.timeZone) } : {}),
      transparency: input.transparency ?? (when.allDay ? "free" : "busy"), visibility: input.visibility ?? "default", ...(input.color ? { color: input.color } : {}),
      status: "confirmed", organizer, attendees: await attendeesOf(context, input.attendees, organizer), attachments: attachmentsOf(input.attachments),
      version: 1, createdAt: now(), createdBy: context.actor.id, updatedAt: now(),
    });
    await repository.atomically(async (store) => {
      await store.putEvent(event);
      await publish(context, "calendar.event.created", { calendar: calendar.id, event: id }, calendar.id);
    });
    return wire(event, await access.level(context, calendar), context.actor.id);
  }

  /** The changes of an input applied to an event, its time worked out again when its time changed. */
  async function changed(context: ExecutionContext, input: EventInput, calendar: StoredCalendar, before: StoredEvent): Promise<Omit<StoredEvent, "rangeStart" | "rangeEnd">> {
    const timeChanged = ["allDay", "start", "end", "timeZone", "dst"].some((key) => input[key as keyof EventInput] !== undefined);
    const when = timeChanged ? await timing(context, input, calendar, before) : undefined;
    const next = { ...before, ...(when ?? {}) } as StoredEvent;
    if (when?.allDay) { delete next.timeZone; delete next.startInstant; delete next.endInstant; }
    if (input.title !== undefined) next.title = input.title.trim();
    for (const key of ["description", "location"] as const) {
      if (input[key] === undefined) continue;
      if (input[key]) next[key] = input[key]; else delete next[key];
    }
    if (input.color !== undefined) { if (input.color) next.color = input.color; else delete next.color; }
    if (input.transparency) next.transparency = input.transparency;
    if (input.visibility) next.visibility = input.visibility;
    next.attendees = await attendeesOf(context, input.attendees, before.organizer, before.attendees);
    next.attachments = attachmentsOf(input.attachments, before.attachments);
    if (input.recurrence !== undefined) {
      const recurrence = recurrenceOf(input.recurrence, next.start, next.allDay, next.timeZone);
      if (recurrence) next.recurrence = recurrence; else delete next.recurrence;
    } else if (next.recurrence && when) {
      // The series moved on its clock: its taken-out starts move with it, so they still name the same occurrences.
      next.recurrence = shifted(next.recurrence, before, next);
    }
    next.version = before.version + 1;
    next.updatedAt = now();
    return next;
  }

  /** Moves the starts a recurrence names by the distance its first start moved, on the clock or the calendar. */
  function shifted(recurrence: Recurrence, before: StoredEvent, after: StoredEvent): Recurrence {
    if (before.allDay !== after.allDay) return { rule: recurrence.rule };
    const move = (value: string) => after.allDay
      ? addDays(value, daysBetween(before.start, after.start))
      : addMinutesToLocal(value, minutesBetweenLocal(before.start, after.start));
    return { rule: recurrence.rule, ...(recurrence.exdates ? { exdates: recurrence.exdates.map(move) } : {}), ...(recurrence.rdates ? { rdates: recurrence.rdates.map(move) } : {}) };
  }

  async function updateEvent(context: ExecutionContext, input: EventInput & { id: string; scope?: EditScope; expectedVersion?: number }) {
    const { event, series, calendar } = await found(context, input.id);
    await access.require(context, calendar, "edit");
    const scope: EditScope = input.scope ?? (event.seriesId ? "this" : "all");
    if (input.calendar && input.calendar !== calendar.id) throw new WorkspaceError("unsupported", "An event stays in its calendar here; make it again in the other one.");
    const versionOf = (stored: StoredEvent | undefined) => input.expectedVersion === undefined || input.expectedVersion === stored?.version;
    const level = await access.level(context, calendar);
    if (!event.seriesId || (scope === "all" && !event.recurrenceId)) {
      // A single event, a series as a whole, or a changed occurrence on its own.
      const stored = event.seriesId && scope === "all" ? series! : event;
      if (!versionOf(stored)) throw conflict();
      const next = stamp(await changed(context, input, calendar, stored));
      await repository.atomically(async (store) => {
        if (!await store.putEvent(next, stored.version)) throw conflict();
        await publish(context, "calendar.event.updated", { calendar: calendar.id, event: next.id, scope }, calendar.id);
      });
      return wire(next, level, context.actor.id);
    }
    const master = series!;
    const recurrenceId = event.recurrenceId!;
    if (scope === "this") {
      const there = await repository.event(context.workspace, event.id);
      if (!versionOf(there ?? master)) throw conflict();
      const base: StoredEvent = there ?? { ...event, version: 0 };
      if (input.recurrence) throw new WorkspaceError("invalid_input", "One occurrence does not repeat on its own: change the series to change how it repeats.");
      const next = stamp({ ...await changed(context, { ...input, recurrence: undefined }, calendar, base), seriesId: master.id, recurrenceId, status: "confirmed" });
      delete next.recurrence;
      await repository.atomically(async (store) => {
        if (!await store.putEvent(next, base.version)) throw conflict();
        await publish(context, "calendar.event.updated", { calendar: calendar.id, event: next.id, series: master.id, scope }, calendar.id);
      });
      return wire(next, level, context.actor.id);
    }
    if (!versionOf(master)) throw conflict();
    if (scope === "all" || recurrenceId === master.start) {
      // Changing every occurrence from one of them moves the series by what that one moved.
      const moved: EventInput = { ...input };
      if (input.start !== undefined && !input.allDay && !master.allDay) moved.start = addMinutesToLocal(master.start, minutesBetweenLocal(event.start, input.start));
      if (input.end !== undefined && !master.allDay) moved.end = addMinutesToLocal(moved.start ?? master.start, minutesBetweenLocal(input.start ?? event.start, input.end));
      const next = stamp(await changed(context, moved, calendar, master));
      await repository.atomically(async (store) => {
        if (!await store.putEvent(next, master.version)) throw conflict();
        await publish(context, "calendar.event.updated", { calendar: calendar.id, event: master.id, scope: "all" }, calendar.id);
      });
      return wire(next, level, context.actor.id);
    }
    // This and the following: the series ends before this occurrence and a new one starts from it.
    const rule = parseRule(master.recurrence!.rule);
    const before = { ...rule };
    delete before.count;
    before.until = untilBefore(master, recurrenceId);
    const after = { ...rule };
    if (rule.count !== undefined) after.count = Math.max(1, rule.count - countBefore(master, recurrenceId));
    const earlier = (values: string[] | undefined) => values?.filter((value) => value < recurrenceId);
    const ended = stamp({ ...master, recurrence: { rule: formatRule(before), ...(earlier(master.recurrence!.exdates)?.length ? { exdates: earlier(master.recurrence!.exdates) } : {}), ...(earlier(master.recurrence!.rdates)?.length ? { rdates: earlier(master.recurrence!.rdates) } : {}) }, version: master.version + 1, updatedAt: now() });
    const startFrom: StoredEvent = {
      ...master, ...at(master, recurrenceId), id: randomUUID(), version: 0, createdAt: now(), createdBy: context.actor.id,
      recurrence: { rule: formatRule(after), ...(master.recurrence!.exdates ? { exdates: master.recurrence!.exdates.filter((value) => value >= recurrenceId) } : {}), ...(master.recurrence!.rdates ? { rdates: master.recurrence!.rdates.filter((value) => value >= recurrenceId) } : {}) },
    };
    delete startFrom.source;
    const next = stamp(await changed(context, { ...input, recurrence: input.recurrence ?? undefined }, calendar, startFrom));
    const following = (await repository.overrides(context.workspace, master.id)).filter((entry) => entry.recurrenceId! >= recurrenceId);
    await repository.atomically(async (store) => {
      if (!await store.putEvent(ended, master.version)) throw conflict();
      await store.putEvent(next);
      for (const entry of following) {
        await store.removeEvent(context.workspace, entry.id);
        if (input.start === undefined && input.end === undefined) {
          await store.putEvent({ ...entry, id: occurrenceId(next.id, entry.recurrenceId!), seriesId: next.id });
        }
      }
      await publish(context, "calendar.event.updated", { calendar: calendar.id, event: master.id, scope: "following" }, calendar.id);
      await publish(context, "calendar.event.created", { calendar: calendar.id, event: next.id, series: master.id }, calendar.id);
    });
    return wire(next, level, context.actor.id);
  }

  async function deleteEvent(context: ExecutionContext, input: { id: string; scope?: EditScope }) {
    const { event, series, calendar } = await found(context, input.id);
    await access.require(context, calendar, "edit");
    const scope: EditScope = input.scope ?? (event.seriesId ? "this" : "all");
    await repository.atomically(async (store) => {
      if (!event.seriesId || scope === "all" || (scope === "following" && event.recurrenceId === series!.start)) {
        const id = event.seriesId ?? event.id;
        await store.removeEvent(context.workspace, id);
        await publish(context, "calendar.event.deleted", { calendar: calendar.id, event: id, scope: "all" }, calendar.id);
        return;
      }
      const master = series!;
      const recurrenceId = event.recurrenceId!;
      const recurrence = master.recurrence!;
      if (scope === "this") {
        await store.removeEvent(context.workspace, occurrenceId(master.id, recurrenceId));
        await store.putEvent(stamp({ ...master, recurrence: { ...recurrence, exdates: [...new Set([...recurrence.exdates ?? [], recurrenceId])].sort() }, version: master.version + 1, updatedAt: now() }));
      } else {
        const rule = parseRule(recurrence.rule);
        delete rule.count;
        rule.until = untilBefore(master, recurrenceId);
        for (const entry of await store.overrides(context.workspace, master.id)) if (entry.recurrenceId! >= recurrenceId) await store.removeEvent(context.workspace, entry.id);
        await store.putEvent(stamp({ ...master, recurrence: { ...recurrence, rule: formatRule(rule) }, version: master.version + 1, updatedAt: now() }));
      }
      await publish(context, "calendar.event.deleted", { calendar: calendar.id, event: occurrenceId(master.id, recurrenceId), series: master.id, scope }, calendar.id);
    });
    return { id: input.id, scope };
  }

  async function respond(context: ExecutionContext, input: { id: string; response: Response; scope?: EditScope }) {
    const { event, series, calendar, level } = await found(context, input.id);
    const scope: EditScope = input.scope ?? (event.seriesId ? "this" : "all");
    const target = scope === "all" && series ? series : event;
    if (!target.attendees.some((attendee) => attendee.id === context.actor.id)) throw new WorkspaceError("forbidden", "Only the event's guests answer its invitation.");
    const attendees = target.attendees.map((attendee) => attendee.id === context.actor.id ? { ...attendee, response: input.response } : attendee);
    const stored = event.seriesId && scope === "this" ? await repository.event(context.workspace, event.id) : target;
    const base = stored ?? { ...event, version: 0 };
    const next = stamp({ ...base, attendees, version: base.version + 1, updatedAt: now(), ...(event.seriesId && scope === "this" ? { seriesId: series!.id, recurrenceId: event.recurrenceId } : {}) });
    if (event.seriesId && scope === "this") delete next.recurrence;
    await repository.atomically(async (store) => {
      if (!await store.putEvent(next, base.version)) throw conflict();
      await publish(context, "calendar.event.responded", { calendar: calendar.id, event: next.id, person: context.actor.id, response: input.response }, calendar.id);
    });
    return wire(next, level, context.actor.id);
  }

  async function freeBusy(context: ExecutionContext, input: { people: string[]; from: string; to: string }): Promise<FreeBusy[]> {
    if (!input.people.length || input.people.length > MAX_PEOPLE) throw new WorkspaceError("invalid_input", `Ask for between 1 and ${MAX_PEOPLE} people at a time.`);
    const window = windowOf(input.from, input.to, "UTC");
    const from = time.epochMilliseconds(window.from);
    const to = time.epochMilliseconds(window.to);
    const named = await people(context, input.people).catch((error: unknown) => {
      if (error instanceof WorkspaceError) throw new WorkspaceError("not_found", error.message);
      throw error;
    });
    const answers: FreeBusy[] = [];
    for (const person of named) {
      const primary = await primaryOf(context, { id: person.id, name: person.name });
      const level = await access.level(context, primary);
      if (!atLeastAccess(level, "freeBusy")) { answers.push({ person: { id: person.id, name: person.name }, visible: false, busy: [] }); continue; }
      const rows = [...await repository.events(context.workspace, [primary.id], from, to)];
      const known = new Set(rows.map((row) => row.id));
      for (const row of await repository.invited(context.workspace, person.id, from, to)) if (!known.has(row.id)) rows.push(row);
      const busy: { start: number; end: number }[] = [];
      for (const row of rows.filter((entry) => !entry.seriesId)) {
        for (const occurrence of occurrences(row, rows.filter((entry) => entry.seriesId === row.id), { ...window, days: { from: time.dateOf(window.from, primary.timeZone), to: addDays(time.dateOf(window.to, primary.timeZone), 1) } })) {
          if (occurrence.transparency !== "busy" || occurrence.status === "cancelled") continue;
          if (occurrence.attendees.find((attendee) => attendee.id === person.id)?.response === "declined") continue;
          const start = occurrence.allDay ? time.epochMilliseconds(time.startOfDay(occurrence.start, primary.timeZone)) : time.epochMilliseconds(occurrence.startInstant!);
          const end = occurrence.allDay ? time.epochMilliseconds(time.startOfDay(occurrence.end, primary.timeZone)) : time.epochMilliseconds(occurrence.endInstant!);
          if (end > from && start < to) busy.push({ start: Math.max(start, from), end: Math.min(end, to) });
        }
      }
      busy.sort((left, right) => left.start - right.start);
      const merged: { start: number; end: number }[] = [];
      for (const block of busy) {
        const last = merged.at(-1);
        if (last && block.start <= last.end) last.end = Math.max(last.end, block.end); else merged.push({ ...block });
      }
      // Only when: no title, no place, no guest, no calendar's name (AT-36).
      answers.push({ person: { id: person.id, name: person.name }, visible: true, busy: merged.map((block) => ({ start: time.fromEpochMilliseconds(block.start), end: time.fromEpochMilliseconds(block.end) })) });
    }
    return answers;
  }

  async function importIcs(context: ExecutionContext, input: { calendar?: string; ics: string }) {
    const calendar = input.calendar ? await calendarOf(context, input.calendar) : await primaryOf(context, { id: context.actor.id, name: context.actor.name });
    await access.require(context, calendar, "edit");
    let parsed;
    try { parsed = parseIcs(input.ics, calendar.timeZone); } catch (error) { throw new WorkspaceError("invalid_input", error instanceof Error ? error.message : String(error)); }
    const result = { created: [] as string[], updated: [] as string[], lost: [] as { uid: string; lost: string[] }[], skipped: [...parsed.skipped] };
    await repository.atomically(async (store) => {
      const masters = parsed.events.filter((entry) => !entry.recurrenceId);
      const changedOnes = parsed.events.filter((entry) => entry.recurrenceId);
      for (const entry of masters) {
        const there = await store.bySource(context.workspace, calendar.id, entry.uid);
        const timing = entry.allDay ? { allDay: true, start: entry.start, end: entry.end }
          : { allDay: false, start: entry.start, end: entry.end, timeZone: entry.timeZone!, startInstant: instantOf(entry.start, entry.timeZone!, ICALENDAR_DST), endInstant: instantOf(entry.end, entry.timeZone!, ICALENDAR_DST) };
        if (!entry.allDay && time.epochMilliseconds(timing.endInstant!) < time.epochMilliseconds(timing.startInstant!)) { result.skipped.push({ uid: entry.uid, reason: "It ends before it starts." }); continue; }
        const event = stamp({
          id: there?.id ?? randomUUID(), workspace: context.workspace, calendar: calendar.id, title: entry.title,
          ...(entry.description ? { description: entry.description } : {}), ...(entry.location ? { location: entry.location } : {}), ...timing,
          ...(entry.rule ? { recurrence: { rule: entry.rule, ...(entry.exdates.length ? { exdates: entry.exdates } : {}), ...(entry.rdates.length ? { rdates: entry.rdates } : {}) } } : {}),
          dst: ICALENDAR_DST, transparency: entry.transparency, visibility: entry.visibility, status: "confirmed", organizer: calendar.owner, attendees: [], attachments: [],
          source: { uid: entry.uid, ...(entry.lost.length ? { lost: entry.lost } : {}) },
          version: (there?.version ?? 0) + 1, createdAt: there?.createdAt ?? now(), createdBy: there?.createdBy ?? context.actor.id, updatedAt: now(),
        });
        if (entry.cancelled) { if (there) await store.removeEvent(context.workspace, there.id); continue; }
        await store.putEvent(event);
        (there ? result.updated : result.created).push(event.id);
        if (entry.lost.length) result.lost.push({ uid: entry.uid, lost: entry.lost });
        await publish(context, there ? "calendar.event.updated" : "calendar.event.created", { calendar: calendar.id, event: event.id, imported: true }, calendar.id);
      }
      for (const entry of changedOnes) {
        const series = await store.bySource(context.workspace, calendar.id, entry.uid);
        if (!series?.recurrence) { result.skipped.push({ uid: entry.uid, reason: `It changes an occurrence (${entry.recurrenceId}) of a series that is not here.` }); continue; }
        if (entry.cancelled) {
          await store.putEvent(stamp({ ...series, recurrence: { ...series.recurrence, exdates: [...new Set([...series.recurrence.exdates ?? [], entry.recurrenceId!])].sort() }, version: series.version + 1, updatedAt: now() }));
          continue;
        }
        const id = occurrenceId(series.id, entry.recurrenceId!);
        const there = await store.event(context.workspace, id);
        const timing = entry.allDay ? { allDay: true, start: entry.start, end: entry.end }
          : { allDay: false, start: entry.start, end: entry.end, timeZone: entry.timeZone!, startInstant: instantOf(entry.start, entry.timeZone!, ICALENDAR_DST), endInstant: instantOf(entry.end, entry.timeZone!, ICALENDAR_DST) };
        const occurrence = stamp({
          ...series, ...timing, id, seriesId: series.id, recurrenceId: entry.recurrenceId, title: entry.title,
          ...(entry.description ? { description: entry.description } : {}), ...(entry.location ? { location: entry.location } : {}),
          transparency: entry.transparency, visibility: entry.visibility, version: (there?.version ?? 0) + 1, updatedAt: now(),
        });
        delete occurrence.recurrence;
        delete occurrence.source;
        await store.putEvent(occurrence);
        (there ? result.updated : result.created).push(id);
      }
    });
    return result;
  }

  async function exportIcs(context: ExecutionContext, input: { calendar?: string }) {
    const calendar = input.calendar ? await calendarOf(context, input.calendar) : await primaryOf(context, { id: context.actor.id, name: context.actor.name });
    await access.require(context, calendar, "details");
    const level = await access.level(context, calendar);
    const rows = (await repository.events(context.workspace, [calendar.id], -OPEN_END, OPEN_END))
      .filter((event) => atLeastAccess(level, "edit") || event.visibility !== "private");
    return { name: calendar.name, ics: writeIcs(rows, calendar.name, time.fromEpochMilliseconds(now())) };
  }

  /**
   * Works out the instants of future timed events again on this runtime's time zone rules (GLB-034, GAT-18): a past
   * instant stays as it was, a future one moves with the rules and the change is told once per organization.
   */
  async function applyZoneRules(context: ExecutionContext | undefined, limit = 500) {
    const rules = rulesVersion();
    const at = now();
    const changedByWorkspace = new Map<string, { event: string; before?: string; after?: string }[]>();
    for (;;) {
      const batch = (await repository.resolvedWithOtherRules(rules, at, limit)).filter((event) => !context || event.workspace === context.workspace);
      if (!batch.length) break;
      for (const event of batch) {
        const next = { ...event, timeZoneRules: rules } as StoredEvent;
        const startAt = time.epochMilliseconds(event.startInstant!);
        if (startAt > at) {
          next.startInstant = instantOf(event.start, event.timeZone!, event.dst);
          next.endInstant = instantOf(event.end, event.timeZone!, event.dst);
        }
        Object.assign(next, span(next));
        await repository.putEvent(next);
        if (next.startInstant !== event.startInstant || next.endInstant !== event.endInstant) {
          const list = changedByWorkspace.get(event.workspace) ?? [];
          list.push({ event: event.id, before: event.startInstant, after: next.startInstant });
          changedByWorkspace.set(event.workspace, list);
        }
      }
      if (batch.length < limit) break;
    }
    for (const [workspace, changes] of changedByWorkspace) {
      const by = context && context.workspace === workspace ? context : { workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation" as const, requestId: randomUUID() };
      await repository.atomically(async () => {
        await publish(by, "calendar.zonerules.applied", { rules, events: changes.map((change) => change.event) });
      });
    }
    return { rules, changed: context ? changedByWorkspace.get(context.workspace) ?? [] : [...changedByWorkspace.values()].flat() };
  }

  return {
    primaryOf, calendarOf, summaries, myCalendars, wire, found, listEvents, createEvent, updateEvent, deleteEvent, respond, freeBusy, importIcs, exportIcs, applyZoneRules,
    people, now, iso,
  };
}
