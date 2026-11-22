import { WorkspaceError } from "@open-workspace/core/errors";
import type { LocalDateTime, PlainDate, TimeZoneId, WeekDay } from "@open-workspace/core/localization";
import { civilOf, dayNumber, daysInMonth, formatDate, formatLocal, isValidCivil, parseDate, parseLocal, type Civil } from "./days.ts";
import { time as defaultTime, type TimeService } from "./time.ts";

/*
 * Repeating by local intent (G4; GLB-031, RFC 5545 section 3.3.10). "Every week at 9 a.m. in New York" is a local
 * time, a zone and a rule: the rule is expanded on the calendar and the clock, into local times, and only then does
 * each local time meet the zone. So an occurrence is the same occurrence before and after daylight saving time
 * changes, and its local start is its identity (RECURRENCE-ID), which a change of the zone's rules does not move.
 *
 * What is understood: FREQ (YEARLY, MONTHLY, WEEKLY, DAILY, HOURLY, MINUTELY), INTERVAL, COUNT, UNTIL, BYDAY with
 * ordinals, BYMONTHDAY with negative days, BYMONTH, BYSETPOS, BYHOUR, BYMINUTE and WKST. BYYEARDAY, BYWEEKNO and
 * BYSECOND are refused as unsupported, by name, so that an import can say what it could not keep.
 */

export type Frequency = "YEARLY" | "MONTHLY" | "WEEKLY" | "DAILY" | "HOURLY" | "MINUTELY";
export interface WeekDayRule { day: WeekDay; ordinal?: number }
export interface RecurrenceRule {
  freq: Frequency;
  interval: number;
  count?: number;
  /** As RFC 5545 writes it: a date (`20261231`), a UTC time (`20261231T235959Z`) or a local time (`20261231T235959`). */
  until?: string;
  byDay?: WeekDayRule[];
  byMonthDay?: number[];
  byMonth?: number[];
  bySetPos?: number[];
  byHour?: number[];
  byMinute?: number[];
  weekStart: WeekDay;
}

const DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
const FREQUENCIES: Frequency[] = ["YEARLY", "MONTHLY", "WEEKLY", "DAILY", "HOURLY", "MINUTELY"];
const UNSUPPORTED = new Set(["BYYEARDAY", "BYWEEKNO", "BYSECOND", "SECONDLY"]);
const invalid = (message: string) => new WorkspaceError("invalid_input", message);

const integers = (text: string, name: string, low: number, high: number, zero = false) => text.split(",").map((part) => {
  const value = Number(part);
  if (!/^[+-]?\d+$/.test(part) || Math.abs(value) < low || Math.abs(value) > high || (!zero && value === 0)) throw invalid(`${name}=${text} is not a list of numbers from ${low} to ${high}.`);
  return value;
});

/** Reads an RRULE value, such as `FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261231T235959Z`. */
export function parseRule(text: string): RecurrenceRule {
  const value = text.replace(/^RRULE:/i, "").trim();
  if (!value || value.length > 1024) throw invalid("A recurrence rule is needed, such as FREQ=WEEKLY;BYDAY=MO.");
  const parts = new Map<string, string>();
  for (const part of value.split(";")) {
    const [name, given] = part.split("=");
    if (!name || given === undefined) throw invalid(`"${part}" is not a part of a recurrence rule.`);
    const key = name.toUpperCase();
    if (UNSUPPORTED.has(key) || (key === "FREQ" && UNSUPPORTED.has(given.toUpperCase()))) throw new WorkspaceError("unsupported", `${key === "FREQ" ? `FREQ=${given}` : key} is not supported in recurrence rules here.`);
    if (parts.has(key)) throw invalid(`${key} is given twice.`);
    parts.set(key, given.toUpperCase());
  }
  const freq = parts.get("FREQ") as Frequency | undefined;
  if (!freq || !FREQUENCIES.includes(freq)) throw invalid("FREQ is one of YEARLY, MONTHLY, WEEKLY, DAILY, HOURLY and MINUTELY.");
  const known = new Set(["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY", "BYMONTH", "BYSETPOS", "BYHOUR", "BYMINUTE", "WKST"]);
  for (const key of parts.keys()) if (!known.has(key)) throw new WorkspaceError("unsupported", `${key} is not supported in recurrence rules here.`);
  const rule: RecurrenceRule = { freq, interval: 1, weekStart: 1 };
  if (parts.has("INTERVAL")) rule.interval = integers(parts.get("INTERVAL")!, "INTERVAL", 1, 1000)[0];
  if (parts.has("COUNT")) rule.count = integers(parts.get("COUNT")!, "COUNT", 1, 100000)[0];
  if (parts.has("UNTIL")) {
    const until = parts.get("UNTIL")!;
    if (!/^\d{8}(T\d{6}Z?)?$/.test(until)) throw invalid(`UNTIL=${until} is not a date or a time of the form 20261231 or 20261231T235959Z.`);
    rule.until = until;
  }
  if (rule.count !== undefined && rule.until !== undefined) throw invalid("A rule ends by COUNT or by UNTIL, not both.");
  if (parts.has("BYDAY")) {
    rule.byDay = parts.get("BYDAY")!.split(",").map((entry) => {
      const found = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/.exec(entry);
      if (!found) throw invalid(`BYDAY=${entry} is not a day such as MO or 2TU or -1FR.`);
      const ordinal = found[1] ? Number(found[1]) : undefined;
      if (ordinal !== undefined && (ordinal === 0 || Math.abs(ordinal) > 53)) throw invalid(`BYDAY=${entry} has an ordinal outside 1 to 53.`);
      return { day: (DAYS.indexOf(found[2] as typeof DAYS[number]) + 1) as WeekDay, ...(ordinal !== undefined ? { ordinal } : {}) };
    });
  }
  if (parts.has("BYMONTHDAY")) rule.byMonthDay = integers(parts.get("BYMONTHDAY")!, "BYMONTHDAY", 1, 31);
  if (parts.has("BYMONTH")) rule.byMonth = integers(parts.get("BYMONTH")!, "BYMONTH", 1, 12);
  if (parts.has("BYSETPOS")) rule.bySetPos = integers(parts.get("BYSETPOS")!, "BYSETPOS", 1, 366);
  if (parts.has("BYHOUR")) rule.byHour = integers(parts.get("BYHOUR")!, "BYHOUR", 0, 23, true);
  if (parts.has("BYMINUTE")) rule.byMinute = integers(parts.get("BYMINUTE")!, "BYMINUTE", 0, 59, true);
  if (parts.has("WKST")) {
    const day = DAYS.indexOf(parts.get("WKST") as typeof DAYS[number]);
    if (day < 0) throw invalid("WKST is a day such as MO or SU.");
    rule.weekStart = (day + 1) as WeekDay;
  }
  if (rule.byDay?.some((entry) => entry.ordinal !== undefined) && !["MONTHLY", "YEARLY"].includes(freq)) throw invalid("A BYDAY with a number, such as 2TU, belongs to a MONTHLY or YEARLY rule.");
  return rule;
}

/** Writes a rule back as an RRULE value, its parts in a stable order. */
export function formatRule(rule: RecurrenceRule): string {
  const parts = [`FREQ=${rule.freq}`];
  if (rule.interval !== 1) parts.push(`INTERVAL=${rule.interval}`);
  if (rule.count !== undefined) parts.push(`COUNT=${rule.count}`);
  if (rule.until !== undefined) parts.push(`UNTIL=${rule.until}`);
  if (rule.byMonth) parts.push(`BYMONTH=${rule.byMonth.join(",")}`);
  if (rule.byMonthDay) parts.push(`BYMONTHDAY=${rule.byMonthDay.join(",")}`);
  if (rule.byDay) parts.push(`BYDAY=${rule.byDay.map((entry) => `${entry.ordinal ?? ""}${DAYS[entry.day - 1]}`).join(",")}`);
  if (rule.byHour) parts.push(`BYHOUR=${rule.byHour.join(",")}`);
  if (rule.byMinute) parts.push(`BYMINUTE=${rule.byMinute.join(",")}`);
  if (rule.bySetPos) parts.push(`BYSETPOS=${rule.bySetPos.join(",")}`);
  if (rule.weekStart !== 1) parts.push(`WKST=${DAYS[rule.weekStart - 1]}`);
  return parts.join(";");
}

/** A repeating start: the first one, the rules, the starts taken out (EXDATE) and those added (RDATE), all local. */
export interface RecurrenceSet {
  /** A plain date for something all day, a local date and time otherwise. */
  start: PlainDate | LocalDateTime;
  rules: string[];
  exdates?: string[];
  rdates?: string[];
}

export interface ExpandOptions {
  /** The first start wanted, of the same type as the set's start. */
  from?: string;
  /** The first start not wanted any more. */
  to: string;
  /** The zone a timed start is in, needed for an UNTIL written in UTC. */
  timeZone?: TimeZoneId;
  /** At most this many starts are answered. */
  limit?: number;
  time?: TimeService;
}

interface Point { day: number; minute: number }
const weekDayOfNumber = (day: number) => ((((day % 7) + 7 + 3) % 7) + 1) as WeekDay;
const sameKind = (allDay: boolean, text: string) => allDay ? /^\d{4}-\d{2}-\d{2}$/.test(text) : /T/.test(text);

/** The days of a month a rule names, before BYSETPOS: by month day, by weekday with ordinals, or the start's day. */
function daysOfMonth(rule: RecurrenceRule, year: number, month: number, startDay: number): number[] {
  const length = daysInMonth(year, month);
  const first = dayNumber({ year, month, day: 1 });
  let days: number[];
  if (rule.byMonthDay) {
    days = rule.byMonthDay.map((value) => value > 0 ? value : length + value + 1).filter((value) => value >= 1 && value <= length).map((value) => first + value - 1);
    if (rule.byDay) days = days.filter((day) => rule.byDay!.some((entry) => entry.day === weekDayOfNumber(day)));
  } else if (rule.byDay) days = weekdaysIn(rule.byDay, first, length);
  else days = startDay <= length ? [first + startDay - 1] : [];
  return days;
}

/** The days of a span of `length` days from `first` that BYDAY names, ordinals counted within the span. */
function weekdaysIn(byDay: WeekDayRule[], first: number, length: number): number[] {
  const days = new Set<number>();
  for (const { day, ordinal } of byDay) {
    const matching: number[] = [];
    for (let offset = 0; offset < length; offset++) if (weekDayOfNumber(first + offset) === day) matching.push(first + offset);
    if (ordinal === undefined) matching.forEach((entry) => days.add(entry));
    else {
      const picked = ordinal > 0 ? matching[ordinal - 1] : matching[matching.length + ordinal];
      if (picked !== undefined) days.add(picked);
    }
  }
  return [...days].sort((left, right) => left - right);
}

function limited(rule: RecurrenceRule, day: number): boolean {
  const civil = civilOf(day);
  if (rule.byMonth && !rule.byMonth.includes(civil.month)) return false;
  if (rule.byMonthDay) {
    const length = daysInMonth(civil.year, civil.month);
    if (!rule.byMonthDay.some((value) => (value > 0 ? value : length + value + 1) === civil.day)) return false;
  }
  if (rule.byDay && !rule.byDay.some((entry) => entry.day === weekDayOfNumber(day))) return false;
  return true;
}

/** The candidate days of one period of the rule, the `index`-th from the start's. */
function periodDays(rule: RecurrenceRule, start: Civil, startNumber: number, index: number): number[] {
  switch (rule.freq) {
    case "YEARLY": {
      const year = start.year + index;
      if (year > 9999) return [];
      if (rule.byMonthDay || (rule.byDay && rule.byMonth)) return (rule.byMonth ?? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]).flatMap((month) => daysOfMonth(rule, year, month, start.day));
      if (rule.byDay) {
        const first = dayNumber({ year, month: 1, day: 1 });
        return weekdaysIn(rule.byDay, first, dayNumber({ year: year + 1, month: 1, day: 1 }) - first);
      }
      return (rule.byMonth ?? [start.month]).filter((month) => isValidCivil({ year, month, day: start.day })).map((month) => dayNumber({ year, month, day: start.day }));
    }
    case "MONTHLY": {
      const total = start.year * 12 + start.month - 1 + index;
      const year = Math.floor(total / 12);
      const month = total % 12 + 1;
      if (year > 9999 || (rule.byMonth && !rule.byMonth.includes(month))) return [];
      return daysOfMonth(rule, year, month, start.day);
    }
    case "WEEKLY": {
      const weekStart = startNumber - ((weekDayOfNumber(startNumber) - rule.weekStart + 7) % 7) + index * 7;
      const days = rule.byDay ? rule.byDay.map((entry) => weekStart + ((entry.day - rule.weekStart + 7) % 7)) : [startNumber + index * 7];
      return days.filter((day) => !rule.byMonth || rule.byMonth.includes(civilOf(day).month)).sort((left, right) => left - right);
    }
    case "DAILY": {
      const day = startNumber + index;
      return limited(rule, day) ? [day] : [];
    }
    default:
      return [];
  }
}

/** The first day of the `index`-th period of a rule, to know when the periods have passed the window. */
function periodStart(rule: RecurrenceRule, start: Civil, startNumber: number, index: number): number {
  if (rule.freq === "YEARLY") return start.year + index > 9999 ? Infinity : dayNumber({ year: start.year + index, month: 1, day: 1 });
  if (rule.freq === "MONTHLY") {
    const total = start.year * 12 + start.month - 1 + index;
    return Math.floor(total / 12) > 9999 ? Infinity : dayNumber({ year: Math.floor(total / 12), month: total % 12 + 1, day: 1 });
  }
  return startNumber + index * (rule.freq === "WEEKLY" ? 7 : 1) - 6;
}

/** The starts of a rule from its first start, in order, up to `stop` (minutes since 1970-01-01 on the clock). */
function* ruleStarts(rule: RecurrenceRule, first: Point, allDay: boolean, stop: number): Generator<Point> {
  const start = civilOf(first.day);
  if (rule.freq === "HOURLY" || rule.freq === "MINUTELY") {
    const step = (rule.freq === "HOURLY" ? 60 : 1) * rule.interval;
    for (let at = first.day * 1440 + first.minute; at <= stop; at += step) {
      const point = { day: Math.floor(at / 1440), minute: at - Math.floor(at / 1440) * 1440 };
      if (!limited(rule, point.day)) continue;
      if (rule.byHour && !rule.byHour.includes(Math.floor(point.minute / 60))) continue;
      if (rule.byMinute && !rule.byMinute.includes(point.minute % 60)) continue;
      yield point;
    }
    return;
  }
  const hours = allDay ? [0] : rule.byHour ?? [Math.floor(first.minute / 60)];
  const minutes = allDay ? [0] : rule.byMinute ?? [first.minute % 60];
  const times = hours.flatMap((hour) => minutes.map((minute) => hour * 60 + minute)).sort((left, right) => left - right);
  for (let period = 0; periodStart(rule, start, first.day, period) * 1440 <= stop; period += rule.interval) {
    let points = periodDays(rule, start, first.day, period).flatMap((day) => times.map((minute) => ({ day, minute })));
    if (rule.bySetPos) {
      const all = points;
      points = rule.bySetPos.map((position) => position > 0 ? all[position - 1] : all[all.length + position]).filter((point): point is Point => point !== undefined)
        .sort((left, right) => left.day - right.day || left.minute - right.minute);
    }
    for (const point of points) if (point.day > first.day || (point.day === first.day && point.minute >= first.minute)) yield point;
  }
}

/**
 * The starts of a repeating set within a window, in order, of the same type as its start: the first start always,
 * then each rule's, then the RDATEs, less the EXDATEs. COUNT counts from the first start, whatever the window.
 */
export function expand(set: RecurrenceSet, options: ExpandOptions): string[] {
  const allDay = /^\d{4}-\d{2}-\d{2}$/.test(set.start);
  const service = options.time ?? defaultTime;
  const read = (text: string, what: string): Point => {
    if (!sameKind(allDay, text)) throw invalid(`${what} ${text} is not of the same kind as the start ${set.start}: ${allDay ? "a date" : "a date and time"}.`);
    if (allDay) return { day: dayNumber(parseDate(text)), minute: 0 };
    const parts = parseLocal(text);
    return { day: dayNumber(parts), minute: parts.hour * 60 + parts.minute };
  };
  const write = (point: Point): string => allDay ? formatDate(civilOf(point.day))
    : formatLocal({ ...civilOf(point.day), hour: Math.floor(point.minute / 60), minute: point.minute % 60, second: allDay ? 0 : parseLocal(set.start).second });
  const key = (point: Point) => point.day * 1440 + point.minute;
  const first = read(set.start, "The start");
  const from = options.from === undefined ? -Infinity : key(read(options.from, "The window's start"));
  const to = key(read(options.to, "The window's end"));
  const limit = options.limit ?? 5000;
  const found = new Map<number, Point>();
  const add = (point: Point) => { if (key(point) >= from && key(point) < to) found.set(key(point), point); };
  add(first);
  for (const text of set.rules) {
    const rule = parseRule(text);
    let until = Infinity;
    if (rule.until) {
      const date = rule.until.slice(0, 8);
      const civil = { year: Number(date.slice(0, 4)), month: Number(date.slice(4, 6)), day: Number(date.slice(6, 8)) };
      if (!isValidCivil(civil)) throw invalid(`UNTIL=${rule.until} is not a date that exists.`);
      if (rule.until.length === 8) until = dayNumber(civil) * 1440 + (allDay ? 0 : 1439);
      else {
        let local = `${formatDate(civil)}T${rule.until.slice(9, 11)}:${rule.until.slice(11, 13)}:${rule.until.slice(13, 15)}`;
        if (rule.until.endsWith("Z") && !allDay) {
          if (!options.timeZone) throw invalid("An UNTIL in UTC needs the zone of the start to be compared with it.");
          local = service.toLocal(service.instant(`${local}.000Z`), options.timeZone);
        }
        const parts = parseLocal(local);
        until = dayNumber(parts) * 1440 + parts.hour * 60 + parts.minute;
      }
    }
    // The first start always counts as the first occurrence (RFC 5545), whether or not the rule names it.
    let counted = 1;
    let added = 0;
    for (const point of ruleStarts(rule, first, allDay, Math.min(until, to))) {
      const at = key(point);
      if (at > until || at >= to) break;
      if (at === key(first)) continue;
      counted++;
      if (rule.count !== undefined && counted > rule.count) break;
      add(point);
      // Each rule's first `limit` in the window hold the set's first `limit`.
      if (at >= from && ++added > limit) break;
    }
  }
  for (const text of set.rdates ?? []) add(read(text, "An added start"));
  for (const text of set.exdates ?? []) found.delete(key(read(text, "A removed start")));
  return [...found.values()].sort((left, right) => key(left) - key(right)).slice(0, limit).map(write);
}

/** Whether a set repeats without end: none of its rules has COUNT or UNTIL. */
export const endless = (set: RecurrenceSet) => set.rules.some((text) => { const rule = parseRule(text); return rule.count === undefined && rule.until === undefined; });
