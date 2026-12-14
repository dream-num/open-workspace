import { WorkspaceError } from "@open-workspace/core/errors";
import type { DstPolicy, Instant, LocalDateTime, PlainDate, PlainTime, TimeZoneId, WeekDay } from "@open-workspace/core/localization";

/*
 * Time with Temporal's semantics (GLB-027 to GLB-030, GLB-034; docs/design/globalization.md, section 6). Five kinds
 * of time are five types, and each is converted to another only by a function that names what it needs: a local
 * date and time becomes an instant only with a time zone and a policy for the hours daylight saving time skips or
 * repeats, and a plain date becomes an instant only when someone asks for the bounds of that day in a zone.
 *
 * The values are the strings the core's schemas describe (platform/core/src/localization.ts); this file is what
 * works with them. Nothing here reads the runtime's own time zone or parses a date with `Date`: a string is read
 * by its own pattern, field by field, and the only thing asked of the runtime is the offset of a named zone at an
 * instant, through `Intl`. The rules of the zones are a value that is passed (`ZoneRules`), so that a test, or a
 * server that has just been given new time zone data, can compare two sets of rules.
 *
 * Temporal itself is not in the runtimes this runs in (Node 22 and 24), so the adapter is this file. Its results are
 * Temporal's: `resolve` finds what `Temporal.TimeZone.getPossibleInstantsFor` finds, and the policies map to
 * Temporal's disambiguation (`earlier`, `later`; `shiftForward` is its `later` for a gap).
 */

export type { DstPolicy, Instant, LocalDateTime, PlainDate, PlainTime, TimeZoneId, WeekDay };

export interface DateFields { year: number; month: number; day: number }
export interface TimeFields { hour: number; minute: number; second: number; millisecond: number }
export type DateTimeFields = DateFields & TimeFields;

const DAY_MS = 86_400_000;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;
const INSTANT = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?)Z$/;

function invalid(message: string): never {
  throw new WorkspaceError("invalid_input", message);
}
const pad = (value: number, width = 2) => String(value).padStart(width, "0");

/* ---- The proleptic Gregorian calendar, in whole days: no clock and no zone is involved. ---- */

const isLeapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
export function daysInMonth(year: number, month: number): number {
  return month === 2 ? (isLeapYear(year) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
}
/** Days since 1970-01-01 of a date of the calendar. */
function epochDay({ year, month, day }: DateFields): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}
function dateOfEpochDay(days: number): DateFields {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const dayOfEra = z - era * 146097;
  const yearOfEra = Math.floor((dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) / 365);
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shifted = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * shifted + 2) / 5) + 1;
  const month = shifted < 10 ? shifted + 3 : shifted - 9;
  return { year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day };
}

/* ---- Reading and writing the five types. A value that is not of its type is refused, never guessed. ---- */

function dateFields(text: string, what: string): DateFields {
  const match = DATE.exec(text);
  if (!match) invalid(`"${text}" is not ${what}: a date is written YYYY-MM-DD, such as 2026-11-20.`);
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) invalid(`"${text}" is not a day of the calendar.`);
  return { year, month, day };
}
function timeFields(text: string, what: string): TimeFields {
  const match = TIME.exec(text);
  if (!match) invalid(`"${text}" is not ${what}: a clock time is written HH:MM or HH:MM:SS, such as 09:00.`);
  const [hour, minute, second] = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  // A leap second has no place on a wall clock anyone schedules by; 23:59:60 is refused rather than moved.
  if (hour > 23 || minute > 59 || second > 59) invalid(`"${text}" is not a time of the day.`);
  return { hour, minute, second, millisecond: Number((match[4] ?? "").padEnd(3, "0").slice(0, 3)) };
}

export function parsePlainDate(value: PlainDate): DateFields {
  return dateFields(typeof value === "string" ? value : String(value), "a plain date");
}
export function parsePlainTime(value: PlainTime): TimeFields {
  return timeFields(typeof value === "string" ? value : String(value), "a plain time");
}
export function parseLocalDateTime(value: LocalDateTime): DateTimeFields {
  const text = typeof value === "string" ? value : String(value);
  const at = text.indexOf("T");
  if (at < 0 || /[zZ]|[+-]\d{2}:?\d{2}$/.test(text.slice(at))) {
    invalid(`"${text}" is not a local date and time: it is written YYYY-MM-DDTHH:MM without a zone or an offset, such as 2026-11-20T09:00.`);
  }
  return { ...dateFields(text.slice(0, at), "a local date and time"), ...timeFields(text.slice(at + 1), "a local date and time") };
}
/** The milliseconds since the epoch of an instant. An instant is written in UTC with `Z`; anything else is refused. */
export function epochMilliseconds(value: Instant): number {
  const match = INSTANT.exec(typeof value === "string" ? value : String(value));
  if (!match) invalid(`"${String(value)}" is not an instant: it is written in UTC with a Z, such as 2026-11-20T03:00:00.000Z.`);
  const date = dateFields(match[1], "an instant");
  const time = timeFields(match[2], "an instant");
  return epochDay(date) * DAY_MS + time.hour * 3_600_000 + time.minute * 60_000 + time.second * 1000 + time.millisecond;
}

const check = (read: (value: string) => unknown) => (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  try { read(value); return true; } catch { return false; }
};
export const isPlainDate = check(parsePlainDate) as (value: unknown) => value is PlainDate;
export const isPlainTime = check(parsePlainTime) as (value: unknown) => value is PlainTime;
export const isLocalDateTime = check(parseLocalDateTime) as (value: unknown) => value is LocalDateTime;
export const isInstant = check(epochMilliseconds) as (value: unknown) => value is Instant;

export const plainDate = ({ year, month, day }: DateFields): PlainDate => `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
/** A clock time in full, `09:00:00`, with its milliseconds only when it has some. */
export const plainTime = ({ hour, minute, second, millisecond }: TimeFields): PlainTime =>
  `${pad(hour)}:${pad(minute)}:${pad(second)}${millisecond ? `.${pad(millisecond, 3)}` : ""}`;
export const localDateTime = (fields: DateTimeFields): LocalDateTime => `${plainDate(fields)}T${plainTime(fields)}`;
/** An instant from milliseconds since the epoch, always in UTC and always with its milliseconds. */
export function instant(epochMs: number): Instant {
  if (!Number.isFinite(epochMs)) invalid("An instant needs a finite number of milliseconds.");
  const ms = Math.trunc(epochMs);
  const day = Math.floor(ms / DAY_MS);
  const date = dateOfEpochDay(day);
  if (date.year < 1 || date.year > 9999) invalid("An instant lies between the years 0001 and 9999.");
  const rest = ms - day * DAY_MS;
  return `${plainDate(date)}T${pad(Math.floor(rest / 3_600_000))}:${pad(Math.floor(rest / 60_000) % 60)}:${pad(Math.floor(rest / 1000) % 60)}.${pad(rest % 1000, 3)}Z`;
}

/** A local date and time counted as if it were UTC: for arithmetic on wall clocks, never an instant. */
export function localMilliseconds(value: LocalDateTime): number {
  return wallMilliseconds(parseLocalDateTime(value));
}
function wallMilliseconds(fields: DateTimeFields): number {
  return epochDay(fields) * DAY_MS + fields.hour * 3_600_000 + fields.minute * 60_000 + fields.second * 1000 + fields.millisecond;
}
export function localFromMilliseconds(ms: number): LocalDateTime {
  const day = Math.floor(ms / DAY_MS);
  const rest = ms - day * DAY_MS;
  return localDateTime({
    ...dateOfEpochDay(day), hour: Math.floor(rest / 3_600_000), minute: Math.floor(rest / 60_000) % 60, second: Math.floor(rest / 1000) % 60, millisecond: rest % 1000,
  });
}

/* ---- Plain dates and local times: arithmetic on the calendar and the wall clock. ---- */

export const dateOf = (value: LocalDateTime): PlainDate => plainDate(parseLocalDateTime(value));
export const timeOf = (value: LocalDateTime): PlainTime => plainTime(parseLocalDateTime(value));
/** A date and a clock time put together. It is still local: it has no zone until `toInstant` is given one. */
export const atTime = (date: PlainDate, time: PlainTime): LocalDateTime => localDateTime({ ...parsePlainDate(date), ...parsePlainTime(time) });

export const addDays = (date: PlainDate, days: number): PlainDate => plainDate(dateOfEpochDay(epochDay(parsePlainDate(date)) + days));
/** Whole days from one date to another: positive when `to` is later. */
export const daysBetween = (from: PlainDate, to: PlainDate): number => epochDay(parsePlainDate(to)) - epochDay(parsePlainDate(from));
/** Monday is 1 and Sunday 7, as ISO 8601 counts. */
export function weekDayOf(date: PlainDate): WeekDay {
  // 1970-01-01 was a Thursday.
  return ((((epochDay(parsePlainDate(date)) + 3) % 7) + 7) % 7 + 1) as WeekDay;
}
/**
 * The same day of the month a number of calendar months later. A month that has no such day gives its last day
 * (`constrain`, Temporal's default) or is refused (`reject`): 31 January plus a month is 28 or 29 February.
 */
export function addMonths(date: PlainDate, months: number, overflow: "constrain" | "reject" = "constrain"): PlainDate {
  const { year, month, day } = parsePlainDate(date);
  const index = year * 12 + (month - 1) + months;
  const target = { year: Math.floor(index / 12), month: (index % 12 + 12) % 12 + 1 };
  const last = daysInMonth(target.year, target.month);
  if (day > last && overflow === "reject") invalid(`${pad(target.year, 4)}-${pad(target.month)} has no day ${day}.`);
  return plainDate({ ...target, day: Math.min(day, last) });
}
export const compareDates = (left: PlainDate, right: PlainDate): number => daysBetween(right, left);
/** Wall-clock arithmetic on a local date and time: it moves the hands, and knows nothing of any zone's changes. */
export const addLocal = (value: LocalDateTime, milliseconds: number): LocalDateTime => localFromMilliseconds(localMilliseconds(value) + milliseconds);

/**
 * An all-day span, such as an event or a holiday (GLB-029): dates, with an end that is exclusive as iCalendar's
 * `DTEND;VALUE=DATE` is. A one-day event on 20 November ends on the 21st. It is the same days for everyone,
 * wherever they are, and it has no instants until someone asks for a day's bounds in a zone.
 */
export interface AllDaySpan { start: PlainDate; end: PlainDate }
export function allDay(start: PlainDate, days = 1): AllDaySpan {
  if (!Number.isInteger(days) || days < 1) invalid("An all-day span lasts at least one day.");
  return { start: plainDate(parsePlainDate(start)), end: addDays(start, days) };
}
/** The days a span covers, each once. */
export function daysOf(span: AllDaySpan): PlainDate[] {
  const length = daysBetween(span.start, span.end);
  if (length < 1) invalid("An all-day span ends after it starts: its end is the day after its last day.");
  return Array.from({ length }, (_, index) => addDays(span.start, index));
}
/** The last day a span covers: what a person reads as "until", one day before the exclusive end. */
export const lastDayOf = (span: AllDaySpan): PlainDate => addDays(span.end, -1);

/* ---- The clock. ---- */

/** Where "now" comes from. Whoever needs the time is handed a clock; nobody reads the system's on their own (GLB-010). */
export interface IClock {
  now(): Instant;
}
/** The system's clock: the only place that reads it. */
export const systemClock: IClock = { now: () => instant(Date.now()) };
/** A clock that stands still until it is moved, for tests and for one calculation that must see one instant throughout. */
export interface FixedClock extends IClock {
  set(at: Instant): void;
  advance(milliseconds: number): void;
}
export function fixedClock(at: Instant): FixedClock {
  let now = epochMilliseconds(at);
  return { now: () => instant(now), set(next) { now = epochMilliseconds(next); }, advance(milliseconds) { now += milliseconds; } };
}

/* ---- The rules of the time zones. ---- */

/**
 * What a runtime knows about time zones: which there are, the offset of each at an instant, and which release of
 * the IANA database that knowledge is (GLB-034). `version` is `unknown` where the runtime does not say, as a browser
 * does not.
 */
export interface ZoneRules {
  readonly version: string;
  /** Seconds east of UTC in a zone at an instant, or `undefined` for a zone these rules do not have. */
  offsetSeconds(zone: TimeZoneId, epochMs: number): number | undefined;
  zones(): TimeZoneId[];
}

// Meetings share time slots. Cache exact instants only, so neither side of a clock change borrows the other's offset.
const offsets = new Map<string, number>();
const formats = new Map<string, Intl.DateTimeFormat | null>();
function formatOf(zone: string) {
  let format = formats.get(zone);
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat("en-US", {
        timeZone: zone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23", era: "short",
        year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
      });
    } catch {
      format = null;
    }
    // Zones are few and named by the caller's data, not by its size; the bound keeps a flood of wrong names out.
    if (formats.size >= 1024) formats.clear();
    formats.set(zone, format);
  }
  return format;
}

/** The runtime's own rules, through `Intl`. Its data is ICU's; Node says which release of the IANA database that is. */
export const intlZoneRules: ZoneRules = {
  version: (globalThis as { process?: { versions?: { tz?: string } } }).process?.versions?.tz ?? "unknown",
  offsetSeconds(zone, epochMs) {
    if (typeof zone !== "string" || !zone || zone.length > 64) return undefined;
    const key = zone + ":" + epochMs;
    const cached = offsets.get(key);
    if (cached !== undefined) return cached;
    const format = formatOf(zone);
    if (!format) return undefined;
    const parts: Record<string, string> = {};
    for (const { type, value } of format.formatToParts(new Date(epochMs))) parts[type] = value;
    if (parts.era !== "AD") return undefined;
    const local = epochDay({ year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) }) * 86_400
      + Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second);
    const offset = local - Math.floor(epochMs / 1000);
    if (offsets.size >= 4096) offsets.clear();
    offsets.set(key, offset);
    return offset;
  },
  zones() {
    const listed = Intl.supportedValuesOf("timeZone");
    return listed.includes("UTC") ? listed : ["UTC", ...listed];
  },
};

/**
 * Rules as another release of the time zone data would have them: the base's, except that from an instant on a zone
 * has another offset. For comparing what a change of the rules moves (GLB-034) without waiting for one.
 */
export function withZoneChange(base: ZoneRules, version: string, changes: { zone: TimeZoneId; from: Instant; offsetSeconds: number }[]): ZoneRules {
  const changed = changes.map((change) => ({ ...change, fromMs: epochMilliseconds(change.from) }));
  return {
    version,
    offsetSeconds(zone, epochMs) {
      const change = changed.find((entry) => entry.zone === zone && epochMs >= entry.fromMs);
      return change ? change.offsetSeconds : base.offsetSeconds(zone, epochMs);
    },
    zones: () => base.zones(),
  };
}

/** What is known of the past and that no later release changes: if a runtime gets these wrong, its zones are not to be trusted. */
const probes: [zone: string, at: Instant, offsetSeconds: number][] = [
  ["UTC", "2021-06-01T00:00:00Z", 0],
  ["Asia/Tokyo", "2021-06-01T00:00:00Z", 32_400],
  ["Asia/Kolkata", "2021-06-01T00:00:00Z", 19_800],
  ["Asia/Kathmandu", "2021-06-01T00:00:00Z", 20_700],
  ["America/New_York", "2021-03-14T06:59:59Z", -18_000],
  ["America/New_York", "2021-03-14T07:00:00Z", -14_400],
  ["America/New_York", "2021-11-07T05:59:59Z", -14_400],
  ["America/New_York", "2021-11-07T06:00:00Z", -18_000],
  ["Europe/Berlin", "2021-03-28T00:59:59Z", 3600],
  ["Europe/Berlin", "2021-03-28T01:00:00Z", 7200],
  ["Australia/Lord_Howe", "2021-01-01T00:00:00Z", 39_600],
  ["Australia/Lord_Howe", "2021-07-01T00:00:00Z", 37_800],
];

/** What a runtime can do with time zones, for the operations view and for the check before a calculation that matters (GLB-059, GLB-060). */
export interface TimeRuntime {
  /** The release of the IANA database, or `unknown`. */
  tzdb: string;
  /** How many zones the runtime knows. */
  zones: number;
  /** The known past offsets this runtime gets wrong, each as `zone at instant`. Empty when its zones can be trusted. */
  failed: string[];
  /** Its zones can be trusted for showing times. */
  ok: boolean;
  /** Its zones can be trusted and its data has a known release: what a calculation others rely on needs. */
  authoritative: boolean;
}
export function timeRuntime(rules: ZoneRules = intlZoneRules): TimeRuntime {
  const failed = probes.filter(([zone, at, expected]) => {
    try { return rules.offsetSeconds(zone, epochMilliseconds(at)) !== expected; } catch { return true; }
  }).map(([zone, at]) => `${zone} at ${at}`);
  let zones = 0;
  try { zones = rules.zones().length; } catch { /* a runtime without the list has none to offer */ }
  const ok = failed.length === 0;
  return { tzdb: rules.version, zones, failed, ok, authoritative: ok && rules.version !== "unknown" && rules.version !== "" };
}

/* ---- Local times in a zone. ---- */

/** A local date and time that is one instant in its zone. */
export interface ExactLocal { kind: "exact"; instant: Instant; offsetSeconds: number }
/** A local date and time the zone's clocks skip: they go from `offsetBefore` to `offsetAfter` at `transition`. */
export interface SkippedLocal {
  kind: "skipped";
  transition: Instant;
  offsetBefore: number;
  offsetAfter: number;
  /** The wall clock moved on by the length of the gap, and the instant that is: what `shiftForward` takes. */
  shiftedForward: { local: LocalDateTime; instant: Instant };
}
/** A local date and time the zone's clocks show twice: once before `transition` and once after. */
export interface RepeatedLocal {
  kind: "repeated";
  transition: Instant;
  earlier: { instant: Instant; offsetSeconds: number };
  later: { instant: Instant; offsetSeconds: number };
}
export type LocalResolution = ExactLocal | SkippedLocal | RepeatedLocal;

/** What a policy made of a local time: the instant, or none when the policy skips it, and which rule decided. */
export interface ZonedInstant {
  /** Absent when the local time does not exist and the policy is to skip it. */
  instant?: Instant;
  /** `exact`: nothing had to be decided. Otherwise the part of the policy that decided. */
  applied: "exact" | "skip" | "shiftForward" | "earlier" | "later";
  /** The wall clock the instant shows in the zone: the local time asked for, unless it was shifted forward. */
  local?: LocalDateTime;
  resolution: LocalResolution;
}

/** Time for one clock and one set of rules. Every conversion names its zone; none uses the runtime's own. */
export interface ITimeService {
  readonly clock: IClock;
  readonly rules: ZoneRules;
  now(): Instant;
  zones(): TimeZoneId[];
  isZone(zone: string): boolean;
  /** The release of the IANA time zone database the rules are, or `unknown`. */
  databaseVersion(): string;
  runtime(): TimeRuntime;
  /** Stops a calculation others rely on where the zones cannot be trusted or their release is not known (GLB-060). */
  assertAuthoritative(): void;
  /** Seconds east of UTC in a zone at an instant. */
  offsetSeconds(zone: TimeZoneId, at: Instant): number;
  /** The wall clock a zone shows at an instant. */
  toLocal(at: Instant, zone: TimeZoneId): LocalDateTime;
  /** The date in a zone now. */
  today(zone: TimeZoneId): PlainDate;
  /** What a local date and time is in a zone: one instant, none (skipped) or two (repeated), with what explains it. */
  resolve(local: LocalDateTime, zone: TimeZoneId): LocalResolution;
  /** A local date and time as an instant, by a policy. `reject` refuses a skipped or repeated time with the reason and the choices. */
  toInstant(local: LocalDateTime, zone: TimeZoneId, policy: DstPolicy): ZonedInstant;
  /** The first instant of a date in a zone and the first instant of the next: a day there may last 23, 24 or 25 hours. */
  dayBounds(date: PlainDate, zone: TimeZoneId): { start: Instant; end: Instant };
}

/** `UTC+05:45`, for an explanation a person reads. */
export function offsetName(seconds: number): string {
  const absolute = Math.abs(seconds);
  const rest = absolute % 3600;
  return `UTC${seconds < 0 ? "−" : "+"}${pad(Math.floor(absolute / 3600))}:${pad(Math.floor(rest / 60))}${rest % 60 ? `:${pad(rest % 60)}` : ""}`;
}

/** In words, why a local time is skipped or repeated and what the choices are (GLB-030). */
export function explainResolution(local: LocalDateTime, zone: TimeZoneId, resolution: LocalResolution): string {
  const shown = local.replace("T", " ");
  if (resolution.kind === "skipped") {
    return `${shown} does not exist in ${zone}: at ${resolution.transition} its clocks go from ${offsetName(resolution.offsetBefore)} to ${offsetName(resolution.offsetAfter)}. `
      + `Skip it, or move it forward to ${resolution.shiftedForward.local.replace("T", " ")} (${resolution.shiftedForward.instant}).`;
  }
  if (resolution.kind === "repeated") {
    return `${shown} happens twice in ${zone}: at ${resolution.transition} its clocks go from ${offsetName(resolution.earlier.offsetSeconds)} back to ${offsetName(resolution.later.offsetSeconds)}. `
      + `Choose the earlier (${resolution.earlier.instant}) or the later (${resolution.later.instant}).`;
  }
  return `${shown} in ${zone} is ${resolution.instant} (${offsetName(resolution.offsetSeconds)}).`;
}

export function createTimeService(options: { clock?: IClock; rules?: ZoneRules } = {}): ITimeService {
  const clock = options.clock ?? systemClock;
  const rules = options.rules ?? intlZoneRules;
  let checked: TimeRuntime | undefined;
  const runtime = () => checked ??= timeRuntime(rules);

  const offsetAt = (zone: TimeZoneId, epochMs: number): number => {
    // A runtime whose zones are wrong shows wrong times without saying so: nothing is worked out on it.
    if (!runtime().ok) throw new WorkspaceError("unavailable", `Time zones cannot be trusted in this environment: it has ${runtime().failed.join(", ")} wrong.`);
    const offset = rules.offsetSeconds(zone, epochMs);
    if (offset === undefined) invalid(`"${String(zone)}" is not a time zone known here. Use an IANA id, such as Asia/Tokyo.`);
    return offset;
  };
  /** The instant, to the second, at which a zone's offset changes between two instants that have different offsets. */
  const transitionBetween = (zone: TimeZoneId, beforeMs: number, afterMs: number): number => {
    const first = offsetAt(zone, beforeMs);
    let low = Math.floor(beforeMs / 1000), high = Math.ceil(afterMs / 1000);
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (offsetAt(zone, middle * 1000) === first) low = middle; else high = middle;
    }
    return high * 1000;
  };

  function resolveWall(wall: number, zone: TimeZoneId): LocalResolution {
    // The offsets a day before and a day after bracket any change; an instant is right when the zone, asked at that
    // instant, gives back the offset it was made with.
    const before = offsetAt(zone, wall - DAY_MS), after = offsetAt(zone, wall + DAY_MS);
    if (before === after) {
      const ms = wall - before * 1000;
      if (offsetAt(zone, ms) === before) return { kind: "exact", instant: instant(ms), offsetSeconds: before };
    }
    const candidates = [...new Set([before, after])].map((offset) => ({ offset, ms: wall - offset * 1000 })).filter(({ offset, ms }) => offsetAt(zone, ms) === offset)
      .sort((left, right) => left.ms - right.ms);
    if (candidates.length === 1) return { kind: "exact", instant: instant(candidates[0].ms), offsetSeconds: candidates[0].offset };
    if (candidates.length === 2) {
      const [earlier, later] = candidates;
      return {
        kind: "repeated", transition: instant(transitionBetween(zone, earlier.ms, later.ms)),
        earlier: { instant: instant(earlier.ms), offsetSeconds: earlier.offset }, later: { instant: instant(later.ms), offsetSeconds: later.offset },
      };
    }
    // Nothing fits: the clocks jumped over this time. Read with the offset from before the jump, it lands after it,
    // moved on by the length of the gap: RFC 5545's reading of such a time, and Temporal's `later`.
    const shifted = wall - before * 1000;
    return {
      kind: "skipped", transition: instant(transitionBetween(zone, wall - after * 1000, shifted)), offsetBefore: before, offsetAfter: after,
      shiftedForward: { local: localFromMilliseconds(shifted + after * 1000), instant: instant(shifted) },
    };
  }

  function resolve(local: LocalDateTime, zone: TimeZoneId): LocalResolution {
    return resolveWall(localMilliseconds(local), zone);
  }

  function toInstant(local: LocalDateTime, zone: TimeZoneId, policy: DstPolicy): ZonedInstant {
    const fields = parseLocalDateTime(local);
    const resolution = resolveWall(wallMilliseconds(fields), zone);
    const normal = localDateTime(fields);
    if (resolution.kind === "exact") return { instant: resolution.instant, applied: "exact", local: normal, resolution };
    if (resolution.kind === "skipped") {
      if (policy.skipped === "skip") return { applied: "skip", resolution };
      if (policy.skipped === "shiftForward") return { instant: resolution.shiftedForward.instant, applied: "shiftForward", local: resolution.shiftedForward.local, resolution };
    } else {
      if (policy.repeated === "earlier") return { instant: resolution.earlier.instant, applied: "earlier", local: normal, resolution };
      if (policy.repeated === "later") return { instant: resolution.later.instant, applied: "later", local: normal, resolution };
    }
    throw new WorkspaceError("invalid_input", explainResolution(local, zone, resolution), {
      detail: resolution.kind === "skipped"
        ? { kind: "skipped", local: normal, timeZone: zone, transition: resolution.transition, shiftedForward: resolution.shiftedForward.instant, choices: ["skip", "shiftForward"] }
        : { kind: "repeated", local: normal, timeZone: zone, transition: resolution.transition, earlier: resolution.earlier.instant, later: resolution.later.instant, choices: ["earlier", "later"] },
      hint: resolution.kind === "skipped" ? "Choose another time, or say what to do with a time that is skipped: skip or shiftForward." : "Say which of the two is meant: earlier or later.",
    });
  }

  const toLocal = (at: Instant, zone: TimeZoneId): LocalDateTime => {
    const ms = epochMilliseconds(at);
    return localFromMilliseconds(ms + offsetAt(zone, ms) * 1000);
  };
  /** The first instant of a date in a zone: midnight, or where midnight is skipped, the first time after it. */
  const startOfDay = (date: PlainDate, zone: TimeZoneId): Instant => {
    const midnight = atTime(date, "00:00");
    const found = resolve(midnight, zone);
    return found.kind === "exact" ? found.instant : found.kind === "repeated" ? found.earlier.instant : found.transition;
  };

  return {
    clock, rules,
    now: () => clock.now(),
    zones: () => rules.zones(),
    isZone: (zone) => typeof zone === "string" && rules.offsetSeconds(zone, 0) !== undefined,
    databaseVersion: () => rules.version,
    runtime,
    assertAuthoritative() {
      const state = runtime();
      if (!state.ok) throw new WorkspaceError("unavailable", `Time zones cannot be trusted in this environment: it has ${state.failed.join(", ")} wrong.`);
      if (!state.authoritative) throw new WorkspaceError("unavailable", "This environment does not say which release of the time zone database it has, so nothing is scheduled by it.");
    },
    offsetSeconds: (zone, at) => offsetAt(zone, epochMilliseconds(at)),
    toLocal,
    today: (zone) => dateOf(toLocal(clock.now(), zone)),
    resolve,
    toInstant,
    dayBounds: (date, zone) => ({ start: startOfDay(date, zone), end: startOfDay(addDays(date, 1), zone) }),
  };
}

/** The policy RFC 5545 gives a local time in a zone: a skipped time is read with the offset before the gap, a repeated one is its first occurrence. */
export const icalendarDstPolicy: DstPolicy = { skipped: "shiftForward", repeated: "earlier" };

const timeService = createTimeService();

/** Use the same calendar for labels and filters. Consecutive midnights can be 23 or 25 hours apart. */
export function calendarDays(zone: TimeZoneId, now = Date.now()) {
  const day = (at: number) => timeService.toLocal(instant(at), zone).slice(0, 10);
  const today = day(now);
  const year = Number(today.slice(0, 4));
  const start = (date: string) => epochMilliseconds(timeService.dayBounds(date, zone).start);
  return {
    day, today, year, start,
    /** Search input can come from a URL, including dates whose boundaries fall outside the instant range. */
    bounds(date: string) {
      if (!isPlainDate(date)) return undefined;
      try {
        const range = timeService.dayBounds(date, zone);
        return { start: epochMilliseconds(range.start), end: epochMilliseconds(range.end) };
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "invalid_input") return undefined;
        throw error;
      }
    },
    end: (date: PlainDate) => epochMilliseconds(timeService.dayBounds(date, zone).end),
    daysAgo: (count: number) => start(addDays(today, -count)),
    yearStart: (offset: number) => start(`${year + offset}-01-01`),
  };
}
