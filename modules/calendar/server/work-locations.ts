import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { plainDateSchema, type PlainDate } from "@open-workspace/core/localization";
import { expandSeries, type EventOccurrence, type EventSeries } from "@open-workspace/intl/recurrence";
import { addDays, epochMilliseconds, instant, isPlainDate, parsePlainDate, plainDate, type ITimeService } from "@open-workspace/intl/time";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { CalendarAccess } from "./access.ts";
import { primaryId } from "./access.ts";
import { calendarEvents } from "./definitions.ts";
import { eventIntervals } from "./resources.ts";
import type { BuildingRecord, CalendarRepository, EventRecord, EventResponseRecord, WorkLocationKind, WorkLocationRecord } from "./repository.ts";

/*
 * Working location (repeating weekly & per-day overrides) and out-of-office / focus-time auto-decline (BP34; CAL-BP-002).
 */

const DAY = 86_400_000;
const MAX_DAYS = 90;

export interface ResolvedWorkLocation {
  date: PlainDate;
  kind: WorkLocationKind;
  buildingId?: string;
  buildingName?: string;
  label?: string;
  source: "override" | "weekly";
}

export interface WeeklyWorkLocation {
  weekday: number;
  kind: WorkLocationKind;
  buildingId?: string;
  buildingName?: string;
  label?: string;
}

const workLocationKindSchema: JsonSchema = {
  type: "string", enum: ["office", "home", "building", "custom"],
  description: "Where the person is working: office, home, an organization building, or a custom label.",
};

const resolvedWorkLocationSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["date", "kind", "source"],
  properties: {
    date: plainDateSchema, kind: workLocationKindSchema,
    buildingId: { type: "string" }, buildingName: { type: "string" }, label: { type: "string" },
    source: { type: "string", enum: ["override", "weekly"] },
  },
};

const weeklyWorkLocationSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["weekday", "kind"],
  properties: {
    weekday: { type: "integer", minimum: 1, maximum: 7, description: "ISO weekday: 1 = Monday through 7 = Sunday." },
    kind: workLocationKindSchema, buildingId: { type: "string" }, buildingName: { type: "string" }, label: { type: "string" },
  },
};

const base = { version: 1, module: "calendar", execution: "inline", openWorld: false } as const;
const everywhere = { ...base, channels: ["http", "mcp", "cli", "automation"] } as const;
const query = { ...everywhere, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...everywhere, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] } } as const;

export const workLocationOperations = {
  listWorkLocations: {
    ...query, id: "calendar.worklocation.list",
    acts: [{ act: "read", resource: "calendar.businesscalendar" }],
    description: "Lists resolved per-day working locations over a date range for the caller and any colleagues whose availability the caller may see, plus the caller's repeating weekly defaults.",
    input: {
      type: "object", additionalProperties: false, required: ["from", "to"],
      properties: {
        from: { ...plainDateSchema, description: "First date (inclusive), YYYY-MM-DD." },
        to: { ...plainDateSchema, description: "Last date (inclusive), YYYY-MM-DD, at most 90 days after from." },
        people: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 200 }, description: "Workspace member IDs to check. Left out: the caller only." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["enabled", "people", "weekly"],
      properties: {
        enabled: { type: "boolean", description: "Whether working locations are enabled by organization settings." },
        people: {
          type: "array",
          items: {
            type: "object", additionalProperties: false, required: ["person", "locations"],
            properties: { person: { type: "string" }, locations: { type: "array", items: resolvedWorkLocationSchema } },
          },
        },
        weekly: { type: "array", items: weeklyWorkLocationSchema, description: "The caller's repeating weekly defaults." },
      },
    },
  },
  setWorkLocation: {
    ...command, id: "calendar.worklocation.set",
    acts: [{ act: "edit", resource: "calendar.businesscalendar", reaches: ["people"] }],
    description: "Sets the caller's working location (office, home, organization building, or custom label) for a specific date or for one or more repeating ISO weekdays (1=Monday..7=Sunday).",
    input: {
      type: "object", additionalProperties: false, required: ["kind"],
      properties: {
        date: { ...plainDateSchema, description: "Specific date (YYYY-MM-DD) for a per-day override. Give either date or weekdays." },
        weekdays: { type: "array", minItems: 1, maxItems: 7, items: { type: "integer", minimum: 1, maximum: 7 }, description: "ISO weekdays (1=Monday..7=Sunday) for repeating weekly defaults." },
        kind: workLocationKindSchema,
        buildingId: { type: "string", maxLength: 200, description: "Required when kind is building." },
        label: { type: "string", maxLength: 200, description: "Custom location label (required when kind is custom)." },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["saved", "kind"],
      properties: {
        saved: { type: "array", items: { type: "string" }, description: "Date or weekly:<weekday> keys saved." },
        kind: workLocationKindSchema, buildingId: { type: "string" }, buildingName: { type: "string" }, label: { type: "string" },
      },
    },
  },
  clearWorkLocation: {
    ...command, id: "calendar.worklocation.clear",
    acts: [{ act: "edit", resource: "calendar.businesscalendar", reaches: ["people"] }],
    description: "Clears the caller's working location override for a specific date or repeating weekly default for given ISO weekdays.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        date: plainDateSchema,
        weekdays: { type: "array", minItems: 1, maxItems: 7, items: { type: "integer", minimum: 1, maximum: 7 } },
      },
    },
    output: { type: "object", additionalProperties: false, required: ["cleared"], properties: { cleared: { type: "array", items: { type: "string" } } } },
  },
} satisfies Record<string, CapabilityDefinition>;

export const workLocationEvents = {
  workLocationChanged: {
    type: "calendar.worklocation.changed", version: 1, resource: "calendar.businesscalendar",
    description: "A workspace member set or cleared their per-day or repeating weekly working location.",
    data: {
      type: "object", additionalProperties: false, required: ["person", "keys", "action"],
      properties: {
        person: { type: "string" },
        keys: { type: "array", items: { type: "string" } },
        action: { type: "string", enum: ["set", "cleared"] },
        kind: workLocationKindSchema,
      },
    },
  },
} satisfies Record<string, EventDefinition>;

/** ISO weekday 1 (Monday) .. 7 (Sunday) for a PlainDate. */
export function isoWeekday(date: PlainDate): number {
  const { year, month, day } = parsePlainDate(date);
  const utcDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return utcDay === 0 ? 7 : utcDay;
}

export function dateList(from: PlainDate, to: PlainDate): PlainDate[] {
  const days: PlainDate[] = [];
  let cursor = from;
  while (cursor <= to && days.length <= MAX_DAYS + 1) {
    days.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return days;
}

/** Resolve daily working locations for a person from raw rows and building lookup. */
export function resolvePersonWorkLocations(
  rows: WorkLocationRecord[], dates: PlainDate[], buildings: Map<string, BuildingRecord>,
): ResolvedWorkLocation[] {
  const byDate = new Map<string, WorkLocationRecord>();
  for (const row of rows) byDate.set(row.date, row);
  const resolved: ResolvedWorkLocation[] = [];
  for (const date of dates) {
    const exact = byDate.get(date);
    const weekly = byDate.get(`weekly:${isoWeekday(date)}`);
    const chosen = exact ?? weekly;
    if (!chosen) continue;
    const building = chosen.buildingId ? buildings.get(chosen.buildingId) : undefined;
    resolved.push({
      date, kind: chosen.kind, source: exact ? "override" : "weekly",
      ...(chosen.buildingId ? { buildingId: chosen.buildingId } : {}),
      ...(building ? { buildingName: building.name } : {}),
      ...(chosen.label ? { label: chosen.label } : {}),
    });
  }
  return resolved;
}

function isRecurringSeries(series: EventSeries): boolean {
  return Boolean(series.recurrence || series.rdates?.length);
}

function expandForAutoDecline(time: ITimeService, series: EventSeries, from: number, to: number): EventOccurrence[] {
  const window = { from: instant(from), to: instant(to), viewerZone: series.time.kind === "zoned" ? series.time.timeZone : "UTC", limit: 500 };
  try { return expandSeries(time, series, window); }
  catch {
    const { recurrence: _r, ...single } = series;
    return expandSeries(time, single, window);
  }
}

function invitedToOccurrence(record: EventRecord, recurrenceId: string | undefined, person: string): boolean {
  if (record.attendees.includes(person)) return true;
  if (!recurrenceId) return false;
  return Boolean(record.occurrences?.find((entry) => entry.recurrenceId === recurrenceId)?.attendees.includes(person));
}

function declinedReply(person: string, at: number, message?: string, recurrenceId?: string): EventResponseRecord {
  return { person, at, response: "declined", ...(recurrenceId && { recurrenceId }), ...(message && { declineMessage: message }) };
}

/**
 * Checks whether any invited attendee has an overlapping Out-of-Office (or Focus Time with autoDecline)
 * event on their primary calendar, and records automatic `declined` responses (per-occurrence for recurring events).
 * Never declines an organizer's own event; when `recheckExisting` is true (e.g. event retimed), updates prior
 * non-declined responses to `declined` for newly overlapping intervals.
 */
export async function applyAutoDeclinesForAttendees(
  store: CalendarRepository, time: ITimeService, workspace: string, record: EventRecord, recheckExisting = false,
): Promise<EventRecord> {
  const allInvited = [...new Set([...record.attendees, ...(record.occurrences ?? []).flatMap((o) => o.attendees)])]
    .filter((person) => person !== record.createdBy && record.calendar !== primaryId(person));
  if (allInvited.length === 0) return record;
  const nowMs = epochMilliseconds(time.now());
  const from = record.lastAt === null && record.firstAt < nowMs - 2 * DAY ? nowMs - 2 * DAY : record.firstAt;
  const to = record.lastAt !== null ? Math.min(record.lastAt, from + 180 * DAY) : from + 180 * DAY;
  const attendeeCalendars = allInvited.map((person) => primaryId(person));
  const candidateEvents = await store.events(workspace, attendeeCalendars, from, to);
  const oooByPerson = new Map<string, { start: number; end: number; message?: string }[]>();
  for (const other of candidateEvents) {
    if (other.id === record.id) continue;
    const shouldDecline = other.eventKind === "outOfOffice" ? other.autoDecline !== false : (other.eventKind === "focusTime" && other.autoDecline === true);
    if (!shouldDecline) continue;
    const owner = other.calendar.startsWith("primary:") ? other.calendar.slice("primary:".length) : undefined;
    if (!owner || !allInvited.includes(owner)) continue;
    const spans = eventIntervals(time, other.series, from, to);
    if (spans.length === 0) continue;
    const list = oooByPerson.get(owner) ?? [];
    for (const [start, end] of spans) list.push({ start, end, message: other.declineMessage });
    oooByPerson.set(owner, list);
  }
  if (oooByPerson.size === 0) return record;

  const declines: { person: string; recurrenceId?: string; message?: string }[] = [];
  // Pick one matching absence per reply, even if focus time and an absence overlap.
  for (const spans of oooByPerson.values()) spans.sort((a, b) => a.start - b.start);
  if (isRecurringSeries(record.series)) {
    const occurrences = expandForAutoDecline(time, record.series, from, to);
    for (const occ of occurrences) {
      const s1 = epochMilliseconds(occ.start), e1 = epochMilliseconds(occ.end);
      if (e1 <= s1) continue;
      for (const [person, oooSpans] of oooByPerson) {
        if (!invitedToOccurrence(record, occ.recurrenceId, person)) continue;
        const conflict = oooSpans.find(span => s1 < span.end && span.start < e1);
        if (conflict) declines.push({ person, recurrenceId: occ.recurrenceId, message: conflict.message });
      }
    }
  } else {
    const targetIntervals = eventIntervals(time, record.series, from, to);
    if (targetIntervals.length === 0) return record;
    for (const [person, oooSpans] of oooByPerson) {
      const conflict = oooSpans.find(span => targetIntervals.some(([start, end]) => start < span.end && span.start < end));
      if (conflict) declines.push({ person, message: conflict.message });
    }
  }
  if (declines.length === 0) return record;

  const at = epochMilliseconds(time.now());
  const responses: EventResponseRecord[] = [...(record.responses ?? [])];
  let changed = false;
  for (const { person, recurrenceId, message } of declines) {
    const idx = responses.findIndex((r) => r.person === person && r.recurrenceId === recurrenceId);
    if (idx >= 0 && (!recheckExisting || responses[idx].response === "declined")) continue;
    const reply = declinedReply(person, at, message, recurrenceId);
    if (idx >= 0) responses[idx] = reply;
    else responses.push(reply);
    changed = true;
  }
  return changed ? { ...record, responses } : record;
}

/**
 * When a member creates an Out-of-Office (or auto-declining Focus Time) event on their primary calendar,
 * automatically decline existing overlapping invitations they haven't already declined (per-occurrence for
 * recurring invitations, and never declining the organizer's own events).
 */
export async function declineExistingOnOoo(
  store: CalendarRepository, events: Events, time: ITimeService, context: ExecutionContext, record: EventRecord,
): Promise<void> {
  const me = context.actor.id;
  const shouldDecline = record.eventKind === "outOfOffice" ? record.autoDecline !== false : (record.eventKind === "focusTime" && record.autoDecline === true);
  if (!shouldDecline || record.calendar !== primaryId(me)) return;
  const nowMs = epochMilliseconds(time.now());
  const from = record.lastAt === null && record.firstAt < nowMs - 2 * DAY ? nowMs - 2 * DAY : record.firstAt;
  const to = record.lastAt !== null ? Math.min(record.lastAt, from + 180 * DAY) : from + 180 * DAY;
  const oooIntervals = eventIntervals(time, record.series, from, to);
  if (oooIntervals.length === 0) return;
  const invitations = await store.invitations(context.workspace, me, from, to);
  const at = epochMilliseconds(time.now());
  for (const invited of invitations) {
    if (invited.id === record.id) continue;
    if (invited.createdBy === me || invited.calendar === primaryId(me)) continue;
    if (isRecurringSeries(invited.series)) {
      const occurrences = expandForAutoDecline(time, invited.series, from, to);
      const toDecline: string[] = [];
      for (const occ of occurrences) {
        if (!invitedToOccurrence(invited, occ.recurrenceId, me)) continue;
        const s1 = epochMilliseconds(occ.start), e1 = epochMilliseconds(occ.end);
        if (e1 <= s1 || !oooIntervals.some(([s2, e2]) => s1 < e2 && s2 < e1)) continue;
        const effective = (invited.responses ?? []).find((r) => r.person === me && r.recurrenceId === occ.recurrenceId)?.response
          ?? (invited.responses ?? []).find((r) => r.person === me && r.recurrenceId === undefined)?.response;
        if (effective === "declined") continue;
        toDecline.push(occ.recurrenceId);
      }
      if (toDecline.length === 0) continue;
      const declineSet = new Set(toDecline);
      const responses: EventResponseRecord[] = [
        ...(invited.responses ?? []).filter((r) => !(r.person === me && r.recurrenceId !== undefined && declineSet.has(r.recurrenceId))),
        ...toDecline.map(recurrenceId => declinedReply(me, at, record.declineMessage, recurrenceId)),
      ];
      await store.putEvent({ ...invited, responses });
      for (const recurrenceId of toDecline) {
        await events.publish(context, calendarEvents.eventResponded.type, {
          calendar: invited.calendar, event: invited.id, person: me, response: "declined", recurrenceId,
        }, { subject: invited.calendar });
      }
      continue;
    }
    const currentResponse = (invited.responses ?? []).find((r) => r.person === me && r.recurrenceId === undefined);
    if (currentResponse?.response === "declined") continue;
    const invIntervals = eventIntervals(time, invited.series, from, to);
    const overlaps = oooIntervals.some(([s1, e1]) => invIntervals.some(([s2, e2]) => s1 < e2 && s2 < e1));
    if (!overlaps) continue;
    const responses: EventResponseRecord[] = [
      ...(invited.responses ?? []).filter((r) => !(r.person === me && r.recurrenceId === undefined)),
      declinedReply(me, at, record.declineMessage),
    ];
    await store.putEvent({ ...invited, responses });
    await events.publish(context, calendarEvents.eventResponded.type, {
      calendar: invited.calendar, event: invited.id, person: me, response: "declined",
    }, { subject: invited.calendar });
  }
}

export function workLocationCapabilities(options: {
  repository: CalendarRepository;
  access: CalendarAccess;
  events: Events;
  time: ITimeService;
  workingLocationEnabled: (workspace: string) => Promise<boolean>;
}): Capability[] {
  const { repository, access, events, time, workingLocationEnabled } = options;
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const ops = workLocationOperations;

  return [
    capability<{ from: PlainDate; to: PlainDate; people?: string[] }>(ops.listWorkLocations, async (input, context) => {
      if (!isPlainDate(input.from) || !isPlainDate(input.to)) throw new WorkspaceError("invalid_input", "Provide valid YYYY-MM-DD dates for from and to.");
      const from = plainDate(parsePlainDate(input.from)), to = plainDate(parsePlainDate(input.to));
      if (to < from) throw new WorkspaceError("invalid_input", "to must be on or after from.");
      const dates = dateList(from, to);
      if (dates.length > MAX_DAYS + 1) throw new WorkspaceError("invalid_input", `Ask for at most ${MAX_DAYS} days at a time.`);
      const enabled = await workingLocationEnabled(context.workspace);
      if (!enabled) return { enabled: false, people: [], weekly: [] };
      const requested = [...new Set(input.people?.length ? input.people : [context.actor.id])];
      const allowedPeople: string[] = [];
      for (const person of requested) {
        if (person === context.actor.id) { allowedPeople.push(person); continue; }
        const cal = await access.calendar(context.workspace, primaryId(person));
        if (cal && await access.level(context, cal)) allowedPeople.push(person);
      }
      const [rows, buildings] = await Promise.all([
        repository.workLocations(context.workspace, [...new Set([...allowedPeople, context.actor.id])], dates),
        repository.buildings(context.workspace),
      ]);
      const buildingMap = new Map(buildings.map((b) => [b.id, b]));
      const byPerson = new Map<string, WorkLocationRecord[]>();
      for (const row of rows) {
        const list = byPerson.get(row.person) ?? [];
        list.push(row);
        byPerson.set(row.person, list);
      }
      const weekly: WeeklyWorkLocation[] = [];
      for (let day = 1; day <= 7; day++) {
        const found = (byPerson.get(context.actor.id) ?? []).find((row) => row.date === `weekly:${day}`);
        if (!found) continue;
        const bld = found.buildingId ? buildingMap.get(found.buildingId) : undefined;
        weekly.push({
          weekday: day, kind: found.kind,
          ...(found.buildingId ? { buildingId: found.buildingId } : {}),
          ...(bld ? { buildingName: bld.name } : {}),
          ...(found.label ? { label: found.label } : {}),
        });
      }
      return {
        enabled: true,
        people: allowedPeople.map((person) => ({
          person, locations: resolvePersonWorkLocations(byPerson.get(person) ?? [], dates, buildingMap),
        })),
        weekly,
      };
    }),
    capability<{ date?: PlainDate; weekdays?: number[]; kind: WorkLocationKind; buildingId?: string; label?: string }>(ops.setWorkLocation, async (input, context) => {
      if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Working locations belong to a person.");
      if (!await workingLocationEnabled(context.workspace)) {
        throw new WorkspaceError("not_enabled", "Working locations are turned off for your organization.");
      }
      if ((input.date ? 1 : 0) + (input.weekdays?.length ? 1 : 0) !== 1) {
        throw new WorkspaceError("invalid_input", "Provide either a specific date or one or more repeating weekdays.");
      }
      if (input.date !== undefined && !isPlainDate(input.date)) {
        throw new WorkspaceError("invalid_input", "Provide a valid YYYY-MM-DD date.");
      }
      let buildingName: string | undefined;
      if (input.kind === "building") {
        if (!input.buildingId) throw new WorkspaceError("invalid_input", "Name the buildingId when setting a building working location.");
        const building = await repository.building(context.workspace, input.buildingId);
        if (!building) throw new WorkspaceError("not_found", `Building ${input.buildingId} does not exist in this organization.`);
        buildingName = building.name;
      }
      const label = input.label?.trim();
      if (input.kind === "custom" && !label) throw new WorkspaceError("invalid_input", "Provide a label for a custom working location.");
      const keys = input.date
        ? [plainDate(parsePlainDate(input.date))]
        : [...new Set(input.weekdays!)].sort((a, b) => a - b).map((d) => `weekly:${d}`);
      const at = epochMilliseconds(time.now());
      await repository.atomically(async (store) => {
        for (const date of keys) {
          await store.putWorkLocation({
            workspace: context.workspace, person: context.actor.id, date, kind: input.kind,
            ...(input.kind === "building" && input.buildingId ? { buildingId: input.buildingId } : {}),
            ...(label ? { label } : {}),
            updatedAt: at,
          });
        }
        await events.publish(context, workLocationEvents.workLocationChanged.type, {
          person: context.actor.id, keys, action: "set", kind: input.kind,
        }, { subject: context.actor.id });
      });
      return {
        saved: keys, kind: input.kind,
        ...(input.kind === "building" && input.buildingId ? { buildingId: input.buildingId } : {}),
        ...(buildingName ? { buildingName } : {}),
        ...(label ? { label } : {}),
      };
    }),
    capability<{ date?: PlainDate; weekdays?: number[] }>(ops.clearWorkLocation, async (input, context) => {
      if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "Working locations belong to a person.");
      if ((input.date ? 1 : 0) + (input.weekdays?.length ? 1 : 0) !== 1) {
        throw new WorkspaceError("invalid_input", "Provide either a specific date or one or more repeating weekdays to clear.");
      }
      if (input.date !== undefined && !isPlainDate(input.date)) {
        throw new WorkspaceError("invalid_input", "Provide a valid YYYY-MM-DD date.");
      }
      const keys = input.date
        ? [plainDate(parsePlainDate(input.date))]
        : [...new Set(input.weekdays!)].sort((a, b) => a - b).map((d) => `weekly:${d}`);
      await repository.atomically(async (store) => {
        for (const date of keys) await store.removeWorkLocation(context.workspace, context.actor.id, date);
        await events.publish(context, workLocationEvents.workLocationChanged.type, {
          person: context.actor.id, keys, action: "cleared",
        }, { subject: context.actor.id });
      });
      return { cleared: keys };
    }),
  ];
}
