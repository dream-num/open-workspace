import type { JsonSchema } from "./capability.ts";
import {
  instantSchema, localDateTimeSchema, plainDateSchema, plainTimeSchema, timeZoneSchema,
  type Instant, type LocalDateTime, type PlainDate, type PlainTime, type TimeZoneId, type WeekDay,
} from "./localization.ts";

/*
 * Time and calendars between modules (G4; GLB-027 to GLB-034, docs/design/globalization.md, section 6). The five
 * time types are in localization.ts; this file holds what two modules need to agree on once a local time meets a
 * zone: how a local time resolved, a planned occurrence of a schedule and its key, a business calendar and a
 * working-day deadline worked out on one of its versions, and what a runtime can do with time. Calendar, flows and
 * to-dos use them; none of them owns them, so they are here. platform/intl holds the functions that work with them.
 */

/**
 * What a local date and time is in a zone: it happens once (`exact`), the clocks skip over it (`skipped`), or they
 * pass it twice (`repeated`). A person is asked which they mean; automation follows its saved policy (GLB-030).
 */
export type LocalTimeKind = "exact" | "skipped" | "repeated";

export interface LocalTimeResolution {
  local: LocalDateTime;
  timeZone: TimeZoneId;
  kind: LocalTimeKind;
  /**
   * The instants it can mean. One when exact; the earlier and the later when repeated; when skipped, the instant
   * with the offset before the gap and the one with the offset after it, which show as other local times.
   */
  candidates: Instant[];
  /** The instant the policy chose. Absent when the policy skips the time or refuses to choose. */
  instant?: Instant;
  /** The local time that instant shows: another one than `local` when a skipped time was moved forward. */
  shown?: LocalDateTime;
  /** The offset from UTC at the chosen instant, such as `+09:00`. */
  offset?: string;
}

/**
 * One planned run of a schedule (GLB-031, GLB-032). Its identity is the local time the rule produced, not the
 * instant: a change of daylight saving time or of the time zone rules moves the instant and keeps the occurrence,
 * so a retry, a recovery or a recalculation never makes a second one.
 */
export interface PlannedOccurrence {
  /** The schedule it belongs to: a flow's starter, an event's series, a repeating to-do. */
  schedule: string;
  /** The version of the schedule's rule that planned it. */
  version: number;
  local: LocalDateTime;
  kind: LocalTimeKind;
  /** When it runs. Absent when the policy skipped it, which happens to a skipped local time by default. */
  instant?: Instant;
  /** `occurrenceKey(schedule, local)`: what deduplicates its runs. */
  key: string;
}

/** The key of one planned occurrence: the schedule and its local time. The rule's version is not in it, so a rule that changes keeps the runs already made. */
export const occurrenceKey = (schedule: string, local: LocalDateTime) => `${schedule}/${local}`;

/** What to do with occurrences whose time passed while nothing ran them: run the latest once, run every one, or skip them. */
export type MissedPolicy = "runLatest" | "runAll" | "skip";

/** Which business calendar a calculation used, by version (GLB-009, GLB-033). A calculation names it; it is never implied. */
export interface BusinessCalendarRef { id: string; version: number }

export interface WorkingHours { start: PlainTime; end: PlainTime }

/** A day a business calendar names, with where it comes from: a holiday provider and its data, or the company's own. */
export interface BusinessDay { date: PlainDate; name: string; source?: string }

/**
 * An organization's working days and hours (GLB-033). The week's working days, the hours, the holidays that take a
 * working day away, and the shifted working days that make a day off a working day, which are never inferred from
 * a country. Each change is a new version; old versions stay, so that a result worked out on one can be explained.
 */
export interface BusinessCalendar {
  id: string;
  name: string;
  version: number;
  timeZone: TimeZoneId;
  /** The working days of an ordinary week, Monday 1. */
  weekdays: WeekDay[];
  /** The working hours of a working day, in segments, in the calendar's zone. */
  hours: WorkingHours[];
  /** Working days taken off: public holidays, company days. */
  holidays: BusinessDay[];
  /** Days off made working days: shifted working days. */
  workdays: BusinessDay[];
  /** Where the holidays come from: `manual`, or a provider with the version of its data. */
  source: { provider: string; version?: string };
  changedAt?: Instant;
  changedBy?: string;
}

/** A date some working days after another, on one version of a business calendar (GAT-17). */
export interface WorkingDayDeadline {
  from: PlainDate;
  /** How many working days after `from`; negative counts back. `from` itself is not counted. */
  days: number;
  calendar: BusinessCalendarRef;
  date: PlainDate;
}

/** What a newer version of a calendar would make of a deadline worked out on an older one. Listed, never applied by itself. */
export interface DeadlineEffect {
  deadline: WorkingDayDeadline;
  recalculated: WorkingDayDeadline;
  changed: boolean;
}

/**
 * What one runtime can do with time (GLB-034, GLB-059): which implementation of Temporal it runs, the version of the
 * time zone database where the runtime tells it, and how many zones it knows. A browser does not tell its database
 * version, which is why stored instants are worked out on the server.
 */
export interface TimeEnvironment {
  implementation: "native" | "polyfill";
  timeZoneDatabase?: string;
  icu?: string;
  zones: number;
}

export const localTimeKindSchema: JsonSchema = { type: "string", enum: ["exact", "skipped", "repeated"], description: "exact: it happens once; skipped: the clocks skip over it; repeated: they pass it twice." };
export const localTimeResolutionSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["local", "timeZone", "kind", "candidates"],
  properties: {
    local: localDateTimeSchema, timeZone: timeZoneSchema, kind: localTimeKindSchema,
    candidates: { type: "array", items: instantSchema, description: "The instants the local time can mean." },
    instant: { ...instantSchema, description: "The instant the policy chose; absent when it skips the time or refuses to choose." },
    shown: { ...localDateTimeSchema, description: "The local time the chosen instant shows, when it is not the one asked for." },
    offset: { type: "string", pattern: "^[+-]\\d{2}:\\d{2}$", description: "The offset from UTC at the chosen instant." },
  },
};
export const plannedOccurrenceSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["schedule", "version", "local", "kind", "key"],
  properties: {
    schedule: { type: "string" }, version: { type: "integer", minimum: 1 }, local: localDateTimeSchema, kind: localTimeKindSchema,
    instant: instantSchema, key: { type: "string", description: "The schedule and the local time: what deduplicates runs." },
  },
};
export const businessCalendarRefSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "version"],
  properties: { id: { type: "string", minLength: 1, maxLength: 128 }, version: { type: "integer", minimum: 1 } },
};
const businessDaySchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["date", "name"],
  properties: { date: plainDateSchema, name: { type: "string", minLength: 1, maxLength: 200 }, source: { type: "string", maxLength: 200 } },
};
export const businessCalendarSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "name", "version", "timeZone", "weekdays", "hours", "holidays", "workdays", "source"],
  properties: {
    id: { type: "string" }, name: { type: "string" }, version: { type: "integer", minimum: 1 }, timeZone: timeZoneSchema,
    weekdays: { type: "array", items: { type: "integer", minimum: 1, maximum: 7 }, uniqueItems: true, description: "The working days of an ordinary week, Monday 1." },
    hours: { type: "array", items: { type: "object", additionalProperties: false, required: ["start", "end"], properties: { start: plainTimeSchema, end: plainTimeSchema } } },
    holidays: { type: "array", items: businessDaySchema, description: "Working days taken off." },
    workdays: { type: "array", items: businessDaySchema, description: "Days off made working days: shifted working days." },
    source: { type: "object", additionalProperties: false, required: ["provider"], properties: { provider: { type: "string" }, version: { type: "string" } } },
    changedAt: instantSchema, changedBy: { type: "string" },
  },
};
export const workingDayDeadlineSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["from", "days", "calendar", "date"],
  properties: { from: plainDateSchema, days: { type: "integer" }, calendar: businessCalendarRefSchema, date: plainDateSchema },
};
export const deadlineEffectSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["deadline", "recalculated", "changed"],
  properties: { deadline: workingDayDeadlineSchema, recalculated: workingDayDeadlineSchema, changed: { type: "boolean" } },
};
export const timeEnvironmentSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["implementation", "zones"],
  properties: {
    implementation: { type: "string", enum: ["native", "polyfill"] }, timeZoneDatabase: { type: "string" }, icu: { type: "string" },
    zones: { type: "integer", minimum: 0 },
  },
};
