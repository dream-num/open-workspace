import { WorkspaceError } from "@open-workspace/core/errors";
import type { DstPolicy, Instant, LocalDateTime, PlainDate, TimeZoneId, WeekDay } from "@open-workspace/core/localization";
import {
  addDays, atTime, dateOf, daysInMonth, epochMilliseconds, instant, isInstant, isLocalDateTime, isPlainDate, localDateTime, localFromMilliseconds, localMilliseconds, parseLocalDateTime,
  parsePlainDate, plainDate, plainTime, weekDayOf, type ITimeService, type ZonedInstant,
} from "./time.ts";

/*
 * What repeats, by its local intent (GLB-031, GLB-032). "Every week at 9 in New York" is a local time, a zone and
 * a rule; its occurrences are worked out on the wall clock first and each becomes an instant only then, by the
 * zone's rules for its own day and the schedule's policy for the hours daylight saving time skips or repeats. So a
 * meeting at 9 stays at 9 when the clocks change, and a rule never becomes "every 604,800 seconds".
 *
 * Two ways of writing a rule are read here: RFC 5545's RRULE, which calendars exchange, and the five fields of
 * cron, which a flow's schedule is written in (Open Workflow's `schedule.cron`). Both give local date-times in
 * order. An occurrence is named by the local time its rule gave it, which stays the same whatever the zone's rules
 * become and whoever looks at it: that name is what a run or an exception is tied to.
 */

function invalid(message: string): never {
  throw new WorkspaceError("invalid_input", message);
}
function unsupported(message: string): never {
  throw new WorkspaceError("unsupported", message);
}

/* ---- RFC 5545 recurrence rules. ---- */

export type Frequency = "MINUTELY" | "HOURLY" | "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
export interface Recurrence {
  freq: Frequency;
  interval: number;
  count?: number;
  /** The last moment an occurrence may start: a date (through that day), a local time, or an instant, as the rule wrote it. */
  until?: { date: PlainDate } | { local: LocalDateTime } | { instant: Instant };
  byDay?: { day: WeekDay; nth?: number }[];
  byMonthDay?: number[];
  byMonth?: number[];
  byHour?: number[];
  byMinute?: number[];
  bySetPos?: number[];
  weekStart: WeekDay;
}

const DAYS: Record<string, WeekDay> = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7 };
const DAY_NAMES = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
export const frequencies: readonly Frequency[] = ["MINUTELY", "HOURLY", "DAILY", "WEEKLY", "MONTHLY", "YEARLY"];

function integers(part: string, text: string, minimum: number, maximum: number, zero = true): number[] {
  return text.split(",").map((entry) => {
    const value = Number(entry);
    if (!/^[+-]?\d+$/.test(entry) || value < minimum || value > maximum || (!zero && value === 0)) invalid(`${part}=${text} is not a list of whole numbers from ${minimum} to ${maximum}.`);
    return value;
  });
}
const compactDate = (text: string): PlainDate => `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
const compactTime = (text: string) => `${text.slice(0, 2)}:${text.slice(2, 4)}:${text.slice(4, 6)}`;

/**
 * Reads an RRULE, with or without the `RRULE:` in front. A part this does not expand (BYWEEKNO, BYYEARDAY,
 * BYSECOND, SECONDLY) is refused by name: a rule is never run as something simpler than it says.
 */
export function parseRecurrence(rule: string, timeKind?: EventTime["kind"]): Recurrence {
  const parts = new Map<string, string>();
  for (const piece of rule.trim().replace(/^RRULE:/i, "").split(";")) {
    if (!piece) continue;
    const at = piece.indexOf("=");
    const name = piece.slice(0, at).toUpperCase();
    if (at < 1 || parts.has(name)) invalid(`"${rule}" is not a recurrence rule: ${piece || "an empty part"} is not NAME=value, or is there twice.`);
    parts.set(name, piece.slice(at + 1).toUpperCase());
  }
  const take = (name: string) => { const value = parts.get(name); parts.delete(name); return value; };
  const freq = take("FREQ") as Frequency | undefined;
  if (freq === ("SECONDLY" as string)) unsupported("A rule that repeats every second is not supported: the shortest step is a minute.");
  if (!freq || !frequencies.includes(freq)) invalid(`"${rule}" names no FREQ this knows: one of ${frequencies.join(", ")}.`);
  if (timeKind === "allDay" && (freq === "MINUTELY" || freq === "HOURLY")) invalid("An all-day event can repeat daily or less often. Give it a start time for a minute or hour interval.");
  const recurrence: Recurrence = { freq, interval: 1, weekStart: 1 };
  const interval = take("INTERVAL");
  if (interval !== undefined) recurrence.interval = integers("INTERVAL", interval, 1, 100_000)[0];
  const count = take("COUNT");
  if (count !== undefined) recurrence.count = integers("COUNT", count, 1, 1_000_000)[0];
  const until = take("UNTIL");
  if (until !== undefined) {
    if (recurrence.count !== undefined) invalid("A rule ends by COUNT or by UNTIL, not both (RFC 5545).");
    if (/^\d{8}$/.test(until)) recurrence.until = { date: plainDate(parsePlainDate(compactDate(until))) };
    else if (/^\d{8}T\d{6}Z$/.test(until)) { const text = `${compactDate(until)}T${compactTime(until.slice(9))}.000Z`; epochMilliseconds(text); recurrence.until = { instant: text }; }
    else if (/^\d{8}T\d{6}$/.test(until)) recurrence.until = { local: localDateTime(parseLocalDateTime(`${compactDate(until)}T${compactTime(until.slice(9))}`)) };
    else invalid(`UNTIL=${until} is not a date or a date and time as RFC 5545 writes them.`);
  }
  const weekStart = take("WKST");
  if (weekStart !== undefined) recurrence.weekStart = DAYS[weekStart] ?? invalid(`WKST=${weekStart} is not a day of the week.`);
  const byDay = take("BYDAY");
  if (byDay !== undefined) {
    recurrence.byDay = byDay.split(",").map((entry) => {
      const match = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/.exec(entry);
      if (!match) invalid(`BYDAY=${byDay} is not a list of days of the week.`);
      const nth = match[1] === undefined ? undefined : Number(match[1]);
      if (nth !== undefined && (nth === 0 || Math.abs(nth) > 53)) invalid(`BYDAY=${byDay} counts a day of the week that does not exist.`);
      if (nth !== undefined && freq !== "MONTHLY" && freq !== "YEARLY") invalid("A numbered day of the week, such as 2MO, belongs to a monthly or yearly rule (RFC 5545).");
      return { day: DAYS[match[2]], ...(nth !== undefined ? { nth } : {}) };
    });
  }
  const list = (name: string, minimum: number, maximum: number, zero = true) => { const value = take(name); return value === undefined ? undefined : integers(name, value, minimum, maximum, zero); };
  const byMonthDay = list("BYMONTHDAY", -31, 31, false), byMonth = list("BYMONTH", 1, 12), byHour = list("BYHOUR", 0, 23), byMinute = list("BYMINUTE", 0, 59), bySetPos = list("BYSETPOS", -366, 366, false);
  if (byMonthDay) recurrence.byMonthDay = byMonthDay;
  if (byMonth) recurrence.byMonth = byMonth;
  if (byHour) recurrence.byHour = byHour;
  if (byMinute) recurrence.byMinute = byMinute;
  if (bySetPos) recurrence.bySetPos = bySetPos;
  if (byMonthDay && freq === "WEEKLY") invalid("BYMONTHDAY does not go with a weekly rule (RFC 5545).");
  if (bySetPos && !(byDay || byMonthDay || byMonth || byHour || byMinute)) invalid("BYSETPOS chooses among what another BY part gives, and there is none (RFC 5545).");
  if (freq === "YEARLY" && recurrence.byDay && !byMonth) unsupported("A yearly rule with days of the week and no BYMONTH counts them through the whole year, which is not supported. Name the month.");
  if (parts.size) {
    const [name] = parts.keys();
    if (["BYWEEKNO", "BYYEARDAY", "BYSECOND"].includes(name)) unsupported(`${name} is not supported in a recurrence rule. The rule is kept as it was written and not expanded.`);
    invalid(`${name} is not a part of a recurrence rule.`);
  }
  return recurrence;
}

/** A rule as RFC 5545 writes it, parts in a fixed order. */
export function formatRecurrence(recurrence: Recurrence): string {
  const compact = (value: string) => value.replace(/[-:]/g, "").replace(/\.\d+/, "");
  const until = recurrence.until;
  return [
    `FREQ=${recurrence.freq}`,
    recurrence.interval !== 1 ? `INTERVAL=${recurrence.interval}` : "",
    recurrence.count !== undefined ? `COUNT=${recurrence.count}` : "",
    until ? `UNTIL=${"date" in until ? compact(until.date) : "local" in until ? compact(until.local) : compact(until.instant)}` : "",
    recurrence.byMonth ? `BYMONTH=${recurrence.byMonth.join(",")}` : "",
    recurrence.byMonthDay ? `BYMONTHDAY=${recurrence.byMonthDay.join(",")}` : "",
    recurrence.byDay ? `BYDAY=${recurrence.byDay.map(({ day, nth }) => `${nth ?? ""}${DAY_NAMES[day - 1]}`).join(",")}` : "",
    recurrence.byHour ? `BYHOUR=${recurrence.byHour.join(",")}` : "",
    recurrence.byMinute ? `BYMINUTE=${recurrence.byMinute.join(",")}` : "",
    recurrence.bySetPos ? `BYSETPOS=${recurrence.bySetPos.join(",")}` : "",
    recurrence.weekStart !== 1 ? `WKST=${DAY_NAMES[recurrence.weekStart - 1]}` : "",
  ].filter(Boolean).join(";");
}

const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
/** How many periods in a row may give nothing before a rule is taken to have ended: 31 February never comes. */
const EMPTY_PERIODS = 2000;

/** An interval picker supports the FREQ and INTERVAL parts of an RRULE. */
export function parseRepeatInterval(rule: string): Recurrence {
  const parts = rule.trim().replace(/^RRULE:/i, "").split(";");
  if (parts.some(part => !/^(?:FREQ=[A-Z]+|INTERVAL=[1-9][0-9]*)$/i.test(part))) invalid("A repeat interval accepts only FREQ and a positive INTERVAL.");
  return parseRecurrence(rule);
}

const intervalUnits: Record<Frequency, string> = { MINUTELY: "minute", HOURLY: "hour", DAILY: "day", WEEKLY: "week", MONTHLY: "month", YEARLY: "year" };

/** A localized duration for a simple repeat interval, including the plural form of the unit. */
export function repeatIntervalLabel(rule: string, locale: string): string {
  const { freq, interval } = parseRepeatInterval(rule);
  return new Intl.NumberFormat(locale, { style: "unit", unit: intervalUnits[freq], unitDisplay: "long" }).format(interval);
}

/** The days of one month a monthly or yearly rule picks. */
function daysOfMonth(recurrence: Recurrence, year: number, month: number, startDay: number): number[] {
  const last = daysInMonth(year, month);
  const first = plainDate({ year, month, day: 1 });
  const firstWeekDay = weekDayOf(first);
  let days: number[] | undefined;
  if (recurrence.byMonthDay) days = recurrence.byMonthDay.map((day) => day > 0 ? day : last + 1 + day).filter((day) => day >= 1 && day <= last);
  if (recurrence.byDay) {
    const picked: number[] = [];
    for (const { day, nth } of recurrence.byDay) {
      const firstOf = 1 + ((day - firstWeekDay + 7) % 7);
      const all = [];
      for (let at = firstOf; at <= last; at += 7) all.push(at);
      if (nth === undefined) picked.push(...all);
      else { const one = nth > 0 ? all[nth - 1] : all[all.length + nth]; if (one !== undefined) picked.push(one); }
    }
    days = days ? days.filter((day) => picked.includes(day)) : picked;
  }
  // No day named: the day the series started on, in the months that have it.
  days ??= startDay <= last ? [startDay] : [];
  return [...new Set(days)].sort((left, right) => left - right);
}

/** Every local time a rule gives from its start on, in order and without end: COUNT and UNTIL are applied by `localOccurrences`. */
function* candidates(start: LocalDateTime, recurrence: Recurrence): Generator<LocalDateTime> {
  const startFields = parseLocalDateTime(start);
  const startMs = localMilliseconds(start);
  const startDate = dateOf(start);
  const seconds = startFields.second * 1000 + startFields.millisecond;
  const { freq, interval } = recurrence;
  const monthFits = (date: PlainDate) => !recurrence.byMonth || recurrence.byMonth.includes(parsePlainDate(date).month);
  const dayFits = (date: PlainDate) => {
    if (!monthFits(date)) return false;
    if (recurrence.byDay && !recurrence.byDay.some(({ day }) => day === weekDayOf(date))) return false;
    if (recurrence.byMonthDay) {
      const { year, month, day } = parsePlainDate(date);
      const last = daysInMonth(year, month);
      if (!recurrence.byMonthDay.some((wanted) => (wanted > 0 ? wanted : last + 1 + wanted) === day)) return false;
    }
    return true;
  };
  const hours = recurrence.byHour ?? [startFields.hour];
  const minutes = recurrence.byMinute ?? [startFields.minute];
  /** The times of the day on a date, as the rule's hours and minutes give them. */
  const timesOn = (date: PlainDate) => hours.flatMap((hour) => minutes.map((minute) => localMilliseconds(atTime(date, plainTime({ hour, minute, second: 0, millisecond: 0 }))) + seconds));
  const positions = (set: number[]) => {
    const sorted = [...new Set(set)].sort((left, right) => left - right);
    if (!recurrence.bySetPos) return sorted;
    return [...new Set(recurrence.bySetPos.map((position) => position > 0 ? sorted[position - 1] : sorted[sorted.length + position]).filter((value) => value !== undefined))]
      .sort((left, right) => left - right);
  };

  let empty = 0;
  for (let period = 0; empty < EMPTY_PERIODS; period++) {
    let set: number[] = [];
    if (freq === "MINUTELY" || freq === "HOURLY") {
      const at = startMs + period * interval * (freq === "MINUTELY" ? MINUTE : HOUR);
      const fields = parseLocalDateTime(fromMs(at));
      if (dayFits(plainDate(fields)) && (!recurrence.byHour || recurrence.byHour.includes(fields.hour))) {
        if (freq === "MINUTELY") { if (!recurrence.byMinute || recurrence.byMinute.includes(fields.minute)) set = [at]; }
        else set = minutes.map((minute) => at + (minute - startFields.minute) * MINUTE);
      }
    } else if (freq === "DAILY") {
      const date = addDays(startDate, period * interval);
      if (dayFits(date)) set = timesOn(date);
    } else if (freq === "WEEKLY") {
      const weekStart = addDays(startDate, -((weekDayOf(startDate) - recurrence.weekStart + 7) % 7) + period * interval * 7);
      const days = recurrence.byDay?.map(({ day }) => day) ?? [weekDayOf(startDate)];
      for (let offset = 0; offset < 7; offset++) {
        const date = addDays(weekStart, offset);
        if (days.includes(weekDayOf(date)) && monthFits(date)) set.push(...timesOn(date));
      }
    } else {
      const index = startFields.year * 12 + (startFields.month - 1) + period * interval * (freq === "YEARLY" ? 12 : 1);
      const year = Math.floor(index / 12);
      if (year > 9999) return;
      const months = freq === "YEARLY" ? (recurrence.byMonth ?? [startFields.month]) : [index % 12 + 1];
      for (const month of months) {
        if (freq === "MONTHLY" && recurrence.byMonth && !recurrence.byMonth.includes(month)) continue;
        for (const day of daysOfMonth(recurrence, year, month, startFields.day)) set.push(...timesOn(plainDate({ year, month, day })));
      }
    }
    const picked = positions(set).filter((at) => at >= startMs);
    empty = picked.length ? 0 : empty + 1;
    for (const at of picked) yield fromMs(at);
  }
}
const fromMs = localFromMilliseconds;

/** A series on the wall clock: where it starts, how it repeats, and what was taken out of it or added to it. */
export interface LocalSeries {
  start: LocalDateTime;
  /** An RRULE. Without one the series is its start and its added dates. */
  recurrence?: string;
  /** Occurrences taken out (EXDATE), by the local time the rule gave them. */
  exdates?: LocalDateTime[];
  /** Occurrences added beside the rule (RDATE). */
  rdates?: LocalDateTime[];
}

/**
 * The occurrences of a series, in order, as local date-times. The start is the first occurrence, as RFC 5545 has it.
 * `instantOf` is asked only for a rule that ends at an instant (`UNTIL=…Z`): the wall clock alone cannot tell.
 */
export function* localOccurrences(series: LocalSeries, instantOf?: (local: LocalDateTime) => number | undefined): Generator<LocalDateTime> {
  const start = localDateTime(parseLocalDateTime(series.start));
  if (!series.recurrence && !series.exdates?.length && !series.rdates?.length) {
    yield start;
    return;
  }
  const excluded = new Set((series.exdates ?? []).map((value) => localDateTime(parseLocalDateTime(value))));
  const added = [...new Set((series.rdates ?? []).map((value) => localDateTime(parseLocalDateTime(value))))].sort();
  const recurrence = series.recurrence ? parseRecurrence(series.recurrence) : undefined;
  const until = recurrence?.until;
  const past = (local: LocalDateTime): boolean => {
    if (!until) return false;
    if ("date" in until) return dateOf(local) > until.date;
    if ("local" in until) return local > until.local;
    if (!instantOf) invalid("A rule that ends at an instant (UNTIL with a Z) needs its time zone to be expanded.");
    const at = instantOf(local);
    return at !== undefined && at > epochMilliseconds(until.instant);
  };
  let counted = 0;
  let last: LocalDateTime | undefined;
  function* ruled(): Generator<LocalDateTime> {
    // The start is an occurrence even when the rule would not have picked it, and it counts.
    if (past(start)) return;
    counted = 1;
    yield start;
    if (!recurrence) return;
    for (const candidate of candidates(start, recurrence)) {
      if (candidate === start) continue;
      if (recurrence.count !== undefined && counted >= recurrence.count) return;
      if (past(candidate)) return;
      counted++;
      yield candidate;
    }
  }
  const rule = ruled();
  let next = rule.next();
  let extra = 0;
  while (!next.done || extra < added.length) {
    const fromRule = next.done ? undefined : next.value;
    const fromList = added[extra];
    let value: LocalDateTime;
    if (fromRule !== undefined && (fromList === undefined || fromRule <= fromList)) { value = fromRule; next = rule.next(); } else { value = fromList; extra++; }
    if (value === last || excluded.has(value)) continue;
    last = value;
    yield value;
  }
}

/* ---- Cron, the five fields. ---- */

export interface Cron {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  /** Sunday is 0. */
  daysOfWeek: number[];
  /** Whether the day of the month and the day of the week were left open (`*`): when both are named, either may match. */
  anyDayOfMonth: boolean;
  anyDayOfWeek: boolean;
  source: string;
}

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@hourly": "0 * * * *",
};
const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const CRON_DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

function cronField(text: string, minimum: number, maximum: number, names: string[] | undefined, what: string): number[] {
  const values = new Set<number>();
  const number = (entry: string) => {
    const named = names?.indexOf(entry.toUpperCase()) ?? -1;
    const value = named >= 0 ? named + (what === "month" ? 1 : 0) : /^\d+$/.test(entry) ? Number(entry) : NaN;
    if (Number.isNaN(value) || value < minimum || value > maximum) invalid(`"${text}" is not a ${what} of a cron expression: ${entry || "nothing"} is not from ${minimum} to ${maximum}.`);
    return value;
  };
  for (const piece of text.split(",")) {
    const [range, stepText, ...more] = piece.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (more.length || !range || !Number.isInteger(step) || step < 1) invalid(`"${text}" is not a ${what} of a cron expression.`);
    let from: number, to: number;
    if (range === "*") [from, to] = [minimum, maximum];
    else if (range.includes("-")) { const [left, right, ...rest] = range.split("-"); if (rest.length) invalid(`"${text}" is not a ${what} of a cron expression.`); [from, to] = [number(left), number(right)]; }
    else { from = number(range); to = stepText === undefined ? from : maximum; }
    if (from > to) invalid(`"${text}" is not a ${what} of a cron expression: ${range} runs backwards.`);
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return [...values].sort((left, right) => left - right);
}

/** Reads the five fields of cron: minute, hour, day of the month, month, day of the week. Seconds and years are not part of it. */
export function parseCron(expression: string): Cron {
  const source = expression.trim();
  const fields = (MACROS[source.toLowerCase()] ?? source).split(/\s+/);
  if (fields.length !== 5) invalid(`"${expression}" is not a cron expression: it has five fields, minute, hour, day of the month, month and day of the week, such as 0 9 * * 1.`);
  const daysOfWeek = [...new Set(cronField(fields[4], 0, 7, CRON_DAYS, "day of the week").map((day) => day % 7))].sort((left, right) => left - right);
  return {
    minutes: cronField(fields[0], 0, 59, undefined, "minute"), hours: cronField(fields[1], 0, 23, undefined, "hour"),
    daysOfMonth: cronField(fields[2], 1, 31, undefined, "day of the month"), months: cronField(fields[3], 1, 12, MONTH_NAMES, "month"), daysOfWeek,
    anyDayOfMonth: fields[2] === "*", anyDayOfWeek: fields[4] === "*", source,
  };
}

/** The first local time after `after` that a cron expression names, or `undefined` when it names none (30 February). */
export function nextCron(cron: Cron, after: LocalDateTime): LocalDateTime | undefined {
  const from = parseLocalDateTime(after);
  let date = dateOf(after);
  // Eight years hold every day of the month on every day of the week, and a 29 February.
  for (let days = 0; days <= 366 * 8; days++, date = addDays(date, 1)) {
    const { month, day } = parsePlainDate(date);
    if (!cron.months.includes(month)) continue;
    const inMonth = cron.daysOfMonth.includes(day), inWeek = cron.daysOfWeek.includes(weekDayOf(date) % 7);
    // As cron has always read it: with both named, a day that fits either is taken.
    const fits = cron.anyDayOfMonth && cron.anyDayOfWeek ? true : cron.anyDayOfMonth ? inWeek : cron.anyDayOfWeek ? inMonth : inMonth || inWeek;
    if (!fits) continue;
    for (const hour of cron.hours) {
      if (days === 0 && hour < from.hour) continue;
      for (const minute of cron.minutes) {
        if (days === 0 && hour === from.hour && minute <= from.minute) continue;
        return atTime(date, plainTime({ hour, minute, second: 0, millisecond: 0 }));
      }
    }
  }
  return undefined;
}

/* ---- From the wall clock to instants. ---- */

/** One planned occurrence: the local time that names it, and the instant it is in its zone by the schedule's policy. */
export interface PlannedOccurrence {
  /** The local time the rule gave: the occurrence's name, which no change of the zone's rules alters. */
  occurrence: LocalDateTime;
  /** When it happens. Absent when the local time does not exist that day and the policy skips it. */
  at?: Instant;
  /** How the local time became an instant: `exact`, or the part of the policy that decided. */
  applied: ZonedInstant["applied"];
  /** The wall clock at that instant, when it differs from the occurrence: a skipped time moved forward. */
  shownAs?: LocalDateTime;
}

/** A local occurrence as an instant in its zone, by a policy. */
export function planOccurrence(time: ITimeService, occurrence: LocalDateTime, zone: TimeZoneId, policy: DstPolicy): PlannedOccurrence {
  const made = time.toInstant(occurrence, zone, policy);
  const name = localDateTime(parseLocalDateTime(occurrence));
  return { occurrence: name, ...(made.instant ? { at: made.instant } : {}), applied: made.applied, ...(made.local && made.local !== name ? { shownAs: made.local } : {}) };
}

/**
 * The occurrences of a cron schedule in a zone, in the order of the wall clock, starting after a local time. Each is
 * planned by the policy; one the policy skips is listed without an instant, so that what did not run can be said.
 */
export function* cronOccurrences(time: ITimeService, cron: Cron, zone: TimeZoneId, policy: DstPolicy, after: LocalDateTime): Generator<PlannedOccurrence> {
  for (let next = nextCron(cron, after); next !== undefined; next = nextCron(cron, next)) yield planOccurrence(time, next, zone, policy);
}

/** The occurrences of a series in a zone, each planned by the series' policy. */
export function* zonedOccurrences(time: ITimeService, series: LocalSeries & { timeZone: TimeZoneId; dst: DstPolicy }): Generator<PlannedOccurrence> {
  const instantOf = (local: LocalDateTime) => { const made = time.toInstant(local, series.timeZone, { skipped: "shiftForward", repeated: "earlier" }); return made.instant ? epochMilliseconds(made.instant) : undefined; };
  for (const local of localOccurrences(series, instantOf)) yield planOccurrence(time, local, series.timeZone, series.dst);
}

/* ---- Events and their series (what a calendar keeps; modules/calendar builds on it with L1). ---- */

/**
 * When an event is, in the four ways an event can be (GLB-027 to GLB-029): on whole days, at a local time in a zone
 * of its own, at a local time with no zone decided yet, or at an instant. An all-day event's end is exclusive.
 */
export type EventTime =
  | { kind: "allDay"; start: PlainDate; end: PlainDate }
  | { kind: "zoned"; start: LocalDateTime; end: LocalDateTime; timeZone: TimeZoneId; dst: DstPolicy }
  | { kind: "floating"; start: LocalDateTime; end: LocalDateTime }
  | { kind: "instant"; start: Instant; end: Instant };

/** One change to one occurrence of a series: another time, or its cancellation. Named by the occurrence it changes. */
export interface SeriesOverride {
  /** The start the rule gave the occurrence, in the series' own terms: a date for an all-day series, else a local time or an instant. */
  recurrenceId: string;
  time?: EventTime;
  cancelled?: true;
}
export interface EventSeries {
  /** Stays the same wherever the event goes, so that it is never doubled when it comes back. */
  uid: string;
  time: EventTime;
  recurrence?: string;
  /** Occurrences taken out, by `recurrenceId`. */
  exdates?: string[];
  rdates?: string[];
  overrides?: SeriesOverride[];
}

/** One occurrence of a series, as it happens. */
export interface EventOccurrence {
  /** `uid` and `recurrenceId`: the same for everyone and for good, whatever zone it is looked at in. */
  id: string;
  recurrenceId: string;
  time: EventTime;
  /** The instants it starts and ends at. For an all-day or floating occurrence, in the zone it was asked in. */
  start: Instant;
  end: Instant;
  /** It was changed apart from its series. */
  changed?: true;
  /** A zoned occurrence whose local start was skipped or repeated that day, and what the policy made of it. */
  applied?: ZonedInstant["applied"];
}

/** A stand-in for the time of day on dates, so that all-day series run through the same rule expansion. */
const NOON = "T12:00:00";
const durationMs = (time: EventTime): number => time.kind === "allDay" ? 0
  : time.kind === "instant" ? epochMilliseconds(time.end) - epochMilliseconds(time.start) : localMilliseconds(time.end) - localMilliseconds(time.start);

/** The time of one occurrence of a series that starts at `recurrenceId`: the series' own time moved there, its length kept on the wall clock. */
export function occurrenceTimeAt(series: EventSeries, recurrenceId: string): EventTime {
  const time = series.time;
  if (time.kind === "allDay") { const days = Math.round((localMilliseconds(time.end + NOON) - localMilliseconds(time.start + NOON)) / DAY); return { kind: "allDay", start: recurrenceId, end: addDays(recurrenceId, days) }; }
  if (time.kind === "instant") return { kind: "instant", start: recurrenceId, end: instant(epochMilliseconds(recurrenceId) + durationMs(time)) };
  // At the original start no duration arithmetic is needed. Still normalize the end.
  if (time.start === recurrenceId) return { ...time, end: localDateTime(parseLocalDateTime(time.end)) };
  return { ...time, start: recurrenceId, end: fromMs(localMilliseconds(recurrenceId) + durationMs(time)) };
}

/**
 * The occurrences of an event between two instants, for someone in `viewerZone`. A zoned event happens when its
 * own zone says; an all-day or floating one is the same days and hours on the wall for everyone, and the viewer's
 * zone only decides which of them fall in the range. Cancelled occurrences are left out; changed ones are marked.
 */
export function expandSeries(time: ITimeService, series: EventSeries, range: { from: Instant; to: Instant; viewerZone: TimeZoneId; limit?: number }): EventOccurrence[] {
  const from = epochMilliseconds(range.from), to = epochMilliseconds(range.to);
  const limit = range.limit ?? 1000;
  const own = series.time;
  const overrides = new Map((series.overrides ?? []).map((override) => [override.recurrenceId, override]));
  const lenient: DstPolicy = { skipped: "shiftForward", repeated: "earlier" };
  /** The instants of an occurrence's time, and what its policy did. */
  const bounds = (at: EventTime): { start: number; end: number; applied?: ZonedInstant["applied"] } | undefined => {
    if (at.kind === "instant") return { start: epochMilliseconds(at.start), end: epochMilliseconds(at.end) };
    if (at.kind === "allDay") return { start: epochMilliseconds(time.dayBounds(at.start, range.viewerZone).start), end: epochMilliseconds(time.dayBounds(at.end, range.viewerZone).start) };
    const zone = at.kind === "zoned" ? at.timeZone : range.viewerZone;
    const start = time.toInstant(at.start, zone, at.kind === "zoned" ? at.dst : lenient);
    if (!start.instant) return undefined;
    // The end keeps the event's length on the wall clock; a skipped or repeated end is read as iCalendar reads it.
    const end = time.toInstant(at.end, zone, lenient);
    const startMs = epochMilliseconds(start.instant);
    return { start: startMs, end: Math.max(epochMilliseconds(end.instant!), startMs), ...(start.applied !== "exact" ? { applied: start.applied } : {}) };
  };

  // The rule runs on the wall clock, or on instants for a series kept in UTC: the ids are the starts it gives.
  let ids: Iterable<string>;
  if (own.kind === "instant") {
    const local = (value: Instant) => value.replace(/(\.\d+)?Z$/, "");
    const back = (value: LocalDateTime) => instant(localMilliseconds(value));
    ids = (function* () {
      for (const value of localOccurrences({ start: local(own.start), ...(series.recurrence ? { recurrence: series.recurrence } : {}), exdates: series.exdates?.map(local), rdates: series.rdates?.map(local) }, localMilliseconds)) yield back(value);
    })();
  } else if (own.kind === "allDay") {
    if (series.recurrence) parseRecurrence(series.recurrence, own.kind);
    ids = (function* () {
      for (const value of localOccurrences({ start: own.start + NOON, ...(series.recurrence ? { recurrence: series.recurrence } : {}), exdates: series.exdates?.map((date) => date + NOON), rdates: series.rdates?.map((date) => date + NOON) })) yield dateOf(value);
    })();
  } else {
    const zone = own.kind === "zoned" ? own.timeZone : range.viewerZone;
    ids = localOccurrences({ start: own.start, ...(series.recurrence ? { recurrence: series.recurrence } : {}), exdates: series.exdates, rdates: series.rdates },
      (local) => { const made = time.toInstant(local, zone, lenient).instant; return made ? epochMilliseconds(made) : undefined; });
  }

  const found: EventOccurrence[] = [];
  const seen = new Set<string>();
  const consider = (recurrenceId: string, at: EventTime, span: ReturnType<typeof bounds>, override?: SeriesOverride) => {
    if (seen.has(recurrenceId)) return;
    seen.add(recurrenceId);
    if (override?.cancelled) return;
    if (!span || span.end <= from && !(span.end === span.start && span.start >= from) || span.start >= to) return;
    found.push({
      id: `${series.uid}/${recurrenceId}`, recurrenceId, time: at, start: instant(span.start), end: instant(span.end),
      ...(override?.time ? { changed: true as const } : {}), ...(span.applied ? { applied: span.applied } : {}),
    });
  };
  // An occurrence moved by an override may fall in the range though its original time does not.
  for (const override of overrides.values()) {
    if (override.time && !override.cancelled) consider(override.recurrenceId, override.time, bounds(override.time), override);
  }
  let walked = 0;
  for (const recurrenceId of ids) {
    if (++walked > 100_000 || found.length >= limit) break;
    const at = occurrenceTimeAt(series, recurrenceId);
    const span = bounds(at);
    // A day past the range allows for the widest difference between two zones before the walk stops.
    if (span && span.start >= to + DAY) break;
    consider(recurrenceId, at, span, overrides.get(recurrenceId));
  }
  return found.sort((left, right) => left.start.localeCompare(right.start) || left.id.localeCompare(right.id)).slice(0, limit);
}

/** The series with one occurrence changed or cancelled: "this event" only. The rest of the series is untouched. */
export function overrideOccurrence(series: EventSeries, override: SeriesOverride): EventSeries {
  if (override.time && override.time.kind !== series.time.kind) invalid("One occurrence keeps the kind of time its series has: all-day, in a zone, floating or an instant.");
  return { ...series, overrides: [...(series.overrides ?? []).filter((entry) => entry.recurrenceId !== override.recurrenceId), override] };
}

/**
 * "This and following events": the series ends before an occurrence, and a new series with an id of its own starts
 * there. Changes to single occurrences stay with the part their occurrence is in. A series that ends by COUNT is not
 * split: how many of the count each part gets depends on its exceptions, so the caller ends it by date first.
 */
export function splitSeries(series: EventSeries, at: string, uid: string): { before: EventSeries; following: EventSeries } {
  if (!series.recurrence) invalid("Only an event that repeats can be split into this and following events.");
  const rule = parseRecurrence(series.recurrence, series.time.kind);
  if (rule.count !== undefined) unsupported("A series that ends after a number of times is not split. End it on a date first.");
  const kind = series.time.kind;
  const valid = kind === "allDay" ? isPlainDate(at) : kind === "instant" ? isInstant(at) : isLocalDateTime(at);
  if (!valid) invalid("The occurrence to split at is named by the start its series gives it.");
  const start = series.time.start;
  if (at <= start) invalid("A series is split at an occurrence after its first.");
  // The first part ends just before the occurrence: the day before for dates, a second before otherwise.
  const until: Recurrence["until"] = kind === "allDay" ? { date: addDays(at, -1) }
    : kind === "instant" ? { instant: instant(epochMilliseconds(at) - 1000) } : { local: fromMs(localMilliseconds(at) - 1000) };
  const earlier = (id: string) => id < at;
  const part = (keep: (id: string) => boolean) => ({
    ...(series.exdates ? { exdates: series.exdates.filter(keep) } : {}), ...(series.rdates ? { rdates: series.rdates.filter(keep) } : {}),
    ...(series.overrides ? { overrides: series.overrides.filter((override) => keep(override.recurrenceId)) } : {}),
  });
  return {
    before: { ...series, recurrence: formatRecurrence({ ...rule, until }), ...part(earlier) },
    following: { ...series, uid, time: occurrenceTimeAt(series, at), recurrence: formatRecurrence(rule), ...part((id) => !earlier(id)) },
  };
}
