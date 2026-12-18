import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { FALLBACK_LANGUAGE, productDefaults, type PlainDate, type WeekDay } from "@open-workspace/core/localization";
import { pendingTime, type TimeAnswer, type TimeAsk, type TimeFrame, type TimeMention, type TimeReading, type TimeValue } from "@open-workspace/copilot-contracts";
import { isWorkingDay, addWorkingDays, type BusinessCalendarRules } from "@open-workspace/intl/business";
import { canonicalize } from "@open-workspace/intl/negotiate";
import { addDays, addMonths, atTime, isPlainDate, parsePlainDate, plainDate, weekDayOf, type ITimeService } from "@open-workspace/intl/time";

/*
 * Time in natural language (G8; GLB-051). An expression such as "next Monday", or its Chinese form, is worked out into a typed
 * value under the task's frame: its clock, its time zone, its week rule and its business calendar, all explicit and
 * all named in the answer. Nothing is guessed. Where a phrase is read two ways by people, as "next Friday" said on a
 * Wednesday is, both readings are kept and the person is asked; where it needs what the task did not name, such as a
 * business calendar for working days, it says so. The rules are the workspace's own, the same on every server; the
 * language model is never the one that decides what a date is.
 *
 * English and Simplified Chinese are read, the two languages the workspace's texts are complete in (decision 0009).
 */

/** What a frame is built from: the caller's resolved context, the clock, and what the task named. */
export interface FrameInput {
  context: ExecutionContext;
  time: ITimeService;
  ask?: TimeAsk & { language?: string };
  /** The business calendar the task named, as the calendar module answered it. */
  calendar?: { id: string; version: number; name?: string; rules: BusinessCalendarRules };
}

/**
 * The frame a task reads time in. A value the task names wins over the caller's settings for this task only and is
 * marked `task`; nothing here changes the person's settings, their permissions or where data may go (GLB-052).
 */
export function frameOf({ context, time, ask = {}, calendar }: FrameInput): TimeFrame {
  const localization = context.localization;
  const zone = ask.timeZone ?? localization?.timeZone ?? productDefaults.timeZone;
  if (!time.isZone(zone)) throw new WorkspaceError("invalid_input", `"${zone}" is not a time zone this server knows. Use an IANA id, such as Asia/Tokyo.`);
  const language = ask.language === undefined ? undefined : canonicalize(ask.language);
  if (ask.language !== undefined && !language) throw new WorkspaceError("invalid_input", `"${ask.language}" is not a language tag, such as en-US or zh-CN.`);
  const weekNamed = ask.firstDayOfWeek !== undefined || ask.minimalDaysInFirstWeek !== undefined;
  const now = time.now();
  return {
    now, timeZone: zone, today: time.today(zone),
    week: { firstDay: (ask.firstDayOfWeek ?? localization?.firstDayOfWeek ?? 1) as WeekDay, minimalDays: ask.minimalDaysInFirstWeek ?? localization?.minimalDaysInFirstWeek ?? 4 },
    ...(calendar ? { businessCalendar: { id: calendar.id, version: calendar.version, ...(calendar.name ? { name: calendar.name } : {}) } } : {}),
    language: language ?? localization?.uiLocale ?? FALLBACK_LANGUAGE, formatLocale: localization?.formatLocale ?? productDefaults.formatLocale,
    sources: { timeZone: ask.timeZone ? "task" : "settings", week: weekNamed ? "task" : "settings", language: language ? "task" : "settings" },
    version: `config ${localization?.configRevision ?? "product"}, packs ${localization?.catalogRevision ?? "bundled"}, tzdb ${time.databaseVersion()}`,
  };
}

/* ---- words ---- */

const weekNames = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const dayName = (day: WeekDay) => weekNames[day - 1][0].toUpperCase() + weekNames[day - 1].slice(1);
const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const monthOf = (word: string) => months.findIndex((name) => name.startsWith(word.toLowerCase().replace(".", "").slice(0, 3))) + 1;
const englishNumbers: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
/** The Chinese numerals used for small counts and hours: one to nine, ten, and the other two. */
const chineseDigits: Record<string, number> = { "\u4e00": 1, "\u4e8c": 2, "\u4e24": 2, "\u4e09": 3, "\u56db": 4, "\u4e94": 5, "\u516d": 6, "\u4e03": 7, "\u516b": 8, "\u4e5d": 9 };
function countOf(word: string): number | undefined {
  if (/^\d+$/.test(word)) return Number(word);
  const lower = word.toLowerCase();
  if (lower in englishNumbers) return englishNumbers[lower];
  // Ten alone, ten and a digit (twelve), a digit and ten (twenty), and both (twenty-three).
  const ten = "\u5341";
  if (!word || [...word].some((char) => char !== ten && !(char in chineseDigits))) return undefined;
  if (!word.includes(ten)) return word.length === 1 ? chineseDigits[word] : undefined;
  const [tens, ones] = word.split(ten);
  return (tens ? chineseDigits[tens] ?? Number.NaN : 1) * 10 + (ones ? chineseDigits[ones] ?? Number.NaN : 0);
}
/** The day after the word for week: one to six are Monday to Saturday, and either word for Sunday is Sunday. */
const chineseWeekDay = (char: string): WeekDay => ("\u4e00\u4e8c\u4e09\u56db\u4e94\u516d".indexOf(char) + 1 || 7) as WeekDay;
const longDate = (date: PlainDate) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", year: "numeric", month: "long", day: "numeric" })
  .format(new Date(`${date}T00:00:00Z`));

/* ---- the rules ---- */

interface Read { meaning: string; values: TimeReading[]; question?: string; unresolved?: boolean }

/** Week arithmetic under a frame's rule: weeks start on `firstDay`. */
function weeks(frame: TimeFrame) {
  const { firstDay } = frame.week;
  const startOf = (date: PlainDate) => addDays(date, -((weekDayOf(date) - firstDay + 7) % 7));
  const inWeek = (weekStart: PlainDate, day: WeekDay) => addDays(weekStart, (day - firstDay + 7) % 7);
  const rule = `weeks start on ${dayName(firstDay)}`;
  return { startOf, inWeek, rule };
}
const date = (value: PlainDate, reading: string): TimeReading => ({ value: { kind: "date", date: value }, reading });
const range = (start: PlainDate, end: PlainDate, reading: string): TimeReading => ({ value: { kind: "range", start, end }, reading });
function choose(meaning: string, readings: TimeReading[]): Read {
  const unique = readings.filter((reading, index) => readings.findIndex((other) => JSON.stringify(other.value) === JSON.stringify(reading.value)) === index);
  if (unique.length === 1) return { meaning, values: unique };
  return { meaning, values: unique, question: `Which do you mean: ${unique.map((entry) => entry.reading).join(", or ")}?` };
}

type WeekKind = "next" | "this" | "bare" | "coming" | "last" | "weekAfter" | "inWeek" | "weekBefore";
/** A day of the week, read by how it was said. */
function weekday(frame: TimeFrame, kind: WeekKind, day: WeekDay, weeksAhead = 1): Read {
  const { startOf, inWeek, rule } = weeks(frame);
  const today = frame.today;
  const name = dayName(day);
  const coming = addDays(today, ((day - weekDayOf(today) + 7) % 7) || 7);
  const thisWeek = inWeek(startOf(today), day);
  const later = (count: number) => inWeek(addDays(startOf(today), 7 * count), day);
  switch (kind) {
    case "weekAfter": {
      const target = later(weeksAhead);
      return choose(`${name} of the week ${weeksAhead === 1 ? "after this one" : `${weeksAhead} weeks after this one`} (${rule})`, [date(target, longDate(target))]);
    }
    case "inWeek":
      return choose(`${name} of this week (${rule})${thisWeek < today ? ", which has passed" : ""}`, [date(thisWeek, longDate(thisWeek))]);
    case "weekBefore": {
      const target = later(-1);
      return choose(`${name} of last week (${rule})`, [date(target, longDate(target))]);
    }
    case "coming":
      return choose(`the first ${name} after today`, [date(coming, longDate(coming))]);
    case "next":
      // "Next Friday" is the coming one to some and the one of next week to others; where they differ, ask.
      return choose(`"next ${name}": the coming ${name}, or ${name} of next week (${rule})`, [
        date(coming, `${longDate(coming)} (the coming ${name})`), date(later(1), `${longDate(later(1))} (${name} of next week)`),
      ]);
    case "this":
      return thisWeek >= today
        ? choose(`${name} of this week (${rule})`, [date(thisWeek, longDate(thisWeek))])
        : choose(`"this ${name}": the one earlier this week, or the coming one`, [date(thisWeek, `${longDate(thisWeek)} (earlier this week)`), date(coming, `${longDate(coming)} (the coming one)`)]);
    case "last": {
      const past = addDays(today, -(((weekDayOf(today) - day + 7) % 7) || 7));
      return choose(`"last ${name}": the most recent ${name}, or ${name} of last week (${rule})`, [
        date(past, `${longDate(past)} (the most recent ${name})`), date(later(-1), `${longDate(later(-1))} (${name} of last week)`),
      ]);
    }
    default:
      return weekDayOf(today) === day
        ? choose(`"${name}" said on a ${name}: today, or a week from today`, [date(today, `${longDate(today)} (today)`), date(addDays(today, 7), `${longDate(addDays(today, 7))} (a week from today)`)])
        : choose(`the coming ${name}`, [date(coming, longDate(coming))]);
  }
}

const firstOfMonth = (day: PlainDate, ahead: number) => addMonths(plainDate({ ...parsePlainDate(day), day: 1 }), ahead);
function lastWorkingDay(rules: BusinessCalendarRules, last: PlainDate): PlainDate | undefined {
  for (let back = 0; back < 31; back++) if (isWorkingDay(rules, addDays(last, -back))) return addDays(last, -back);
  return undefined;
}
const needsCalendar = (meaning: string): Read => ({
  meaning, values: [], unresolved: true,
  question: "Working days are counted by a business calendar, and none was named for this task: which calendar, or which date, is meant?",
});
/** The end of a month: its last day, which a business calendar may make the last working day instead. */
function monthEnd(frame: TimeFrame, rules: BusinessCalendarRules | undefined, ahead: number, working: boolean): Read {
  const last = addDays(firstOfMonth(frame.today, ahead + 1), -1);
  const which = ahead === 0 ? "this month" : "next month";
  if (working) {
    if (!rules) return needsCalendar(`the last working day of ${which}`);
    const found = lastWorkingDay(rules, last);
    return found ? choose(`the last working day of ${which}, by ${calendarName(frame)}`, [date(found, longDate(found))]) : needsCalendar(`the last working day of ${which}`);
  }
  if (rules && !isWorkingDay(rules, last)) {
    const found = lastWorkingDay(rules, last);
    if (found) {
      return choose(`the end of ${which}: its last day, which ${calendarName(frame)} does not work, or its last working day`, [
        date(last, `${longDate(last)} (the last day of the month)`), date(found, `${longDate(found)} (the last working day)`),
      ]);
    }
  }
  return choose(`the last day of ${which}`, [date(last, longDate(last))]);
}
const calendarName = (frame: TimeFrame) => frame.businessCalendar ? `the business calendar ${frame.businessCalendar.name ?? frame.businessCalendar.id} (version ${frame.businessCalendar.version})` : "no business calendar";

function inDays(frame: TimeFrame, count: number, unit: string): Read {
  const lower = unit.toLowerCase();
  const target = /^(week|\u5468|\u661f\u671f|\u793c\u62dc)/.test(lower) ? addDays(frame.today, 7 * count)
    : /^(month|\u4e2a?\u6708)/.test(lower) ? addMonths(frame.today, count) : addDays(frame.today, count);
  return choose(`${count} ${/^(week|\u5468|\u661f\u671f|\u793c\u62dc)/.test(lower) ? "week" : /^(month|\u4e2a?\u6708)/.test(lower) ? "month" : "day"}${count === 1 ? "" : "s"} from today`, [date(target, longDate(target))]);
}

/** A date written with its month and day: this year's when it has not passed, else next year's, unless the year is said. */
function calendarDate(frame: TimeFrame, month: number, day: number, year?: number): Read | undefined {
  const { year: now } = parsePlainDate(frame.today);
  const make = (y: number) => {
    const value = `${String(y).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return isPlainDate(value) ? value : undefined;
  };
  if (year !== undefined) {
    const value = make(year);
    return value ? choose("the date as written", [date(value, longDate(value))]) : undefined;
  }
  const thisYear = make(now);
  const value = thisYear && thisYear >= frame.today ? thisYear : make(now + 1);
  return value ? choose("the date as written, in the coming year's", [date(value, longDate(value))]) : undefined;
}

const WEEK_EN = "(monday|tuesday|wednesday|thursday|friday|saturday|sunday)";
const day = (word: string) => (weekNames.indexOf(word.toLowerCase()) + 1) as WeekDay;
const ZH_WEEK = "(?:\u5468|\u661f\u671f|\u793c\u62dc|\u79ae\u62dc)([\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929])";
const ZH_COUNT = "(\\d{1,3}|[\u4e00\u4e8c\u4e24\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341]{1,3})";
const EN_COUNT = "(\\d{1,3}|an?|one|two|three|four|five|six|seven|eight|nine|ten)";
const MONTH_EN = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";

interface Rule { pattern: RegExp; read(match: RegExpExecArray, frame: TimeFrame, rules?: BusinessCalendarRules): Read | undefined }
const rules: Rule[] = [
  { pattern: /\b(\d{4})-(\d{2})-(\d{2})\b/g, read: (m, frame) => calendarDate(frame, Number(m[2]), Number(m[3]), Number(m[1])) },
  { pattern: new RegExp(`\\b${MONTH_EN}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4})\\b)?`, "gi"), read: (m, frame) => calendarDate(frame, monthOf(m[1]), Number(m[2]), m[3] ? Number(m[3]) : undefined) },
  { pattern: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_EN}(?:,?\\s+(\\d{4})\\b)?`, "gi"), read: (m, frame) => calendarDate(frame, monthOf(m[2]), Number(m[1]), m[3] ? Number(m[3]) : undefined) },
  { pattern: /(?:(\d{4})\u5e74)?(\d{1,2})\u6708(\d{1,2})[\u65e5\u53f7\u865f]/g, read: (m, frame) => calendarDate(frame, Number(m[2]), Number(m[3]), m[1] ? Number(m[1]) : undefined) },
  { pattern: /\b(today)\b|\u4eca\u5929|\u4eca\u65e5/gi, read: (_m, frame) => choose("today", [date(frame.today, longDate(frame.today))]) },
  { pattern: /\b(the\s+)?day\s+after\s+tomorrow\b|\u540e\u5929|\u5f8c\u5929/gi, read: (_m, frame) => choose("the day after tomorrow", [date(addDays(frame.today, 2), longDate(addDays(frame.today, 2)))]) },
  { pattern: /\btomorrow\b|\u660e\u5929|\u660e\u65e5/gi, read: (_m, frame) => choose("tomorrow", [date(addDays(frame.today, 1), longDate(addDays(frame.today, 1)))]) },
  { pattern: /\b(the\s+)?day\s+before\s+yesterday\b|\u524d\u5929/gi, read: (_m, frame) => choose("the day before yesterday", [date(addDays(frame.today, -2), longDate(addDays(frame.today, -2)))]) },
  { pattern: /\byesterday\b|\u6628\u5929|\u6628\u65e5/gi, read: (_m, frame) => choose("yesterday", [date(addDays(frame.today, -1), longDate(addDays(frame.today, -1)))]) },
  { pattern: new RegExp(`\\bin\\s+${EN_COUNT}\\s+(days?|weeks?|months?)\\b`, "gi"), read: (m, frame) => inDays(frame, countOf(m[1])!, m[2]) },
  { pattern: new RegExp(`${ZH_COUNT}\\s*(\u5929|\u5468|\u4e2a?\u661f\u671f|\u4e2a?\u793c\u62dc|\u4e2a\u6708)(?:\u540e|\u4ee5\u540e|\u4e4b\u540e)`, "g"), read: (m, frame) => inDays(frame, countOf(m[1])!, m[2].replace("\u4e2a", "")) },
  {
    pattern: new RegExp(`\\b(?:in|within|after)\\s+${EN_COUNT}\\s+(?:working|business)\\s+days?\\b|\\b${EN_COUNT}\\s+(?:working|business)\\s+days?\\s+from\\s+(?:now|today)\\b|${ZH_COUNT}\\s*\u4e2a?\u5de5\u4f5c\u65e5(?:\u540e|\u4ee5\u540e|\u4e4b\u540e|\u5185|\u4e4b\u5185)`, "gi"),
    read: (m, frame, calendar) => {
      const count = countOf(m[1] ?? m[2] ?? m[3])!;
      const meaning = `${count} working day${count === 1 ? "" : "s"} after today`;
      if (!calendar) return needsCalendar(meaning);
      const target = addWorkingDays(calendar, frame.today, count);
      return choose(`${meaning}, by ${calendarName(frame)}`, [date(target, longDate(target))]);
    },
  },
  { pattern: /\b(?:the\s+)?last\s+(?:working|business)\s+day\s+of\s+(?:the|this)\s+month\b|(?:\u672c\u6708|\u8fd9\u4e2a?\u6708)\u6700\u540e\u4e00\u4e2a\u5de5\u4f5c\u65e5/gi, read: (_m, frame, calendar) => monthEnd(frame, calendar, 0, true) },
  { pattern: /\b(?:the\s+)?last\s+(?:working|business)\s+day\s+of\s+next\s+month\b|\u4e0b\u4e2a?\u6708\u6700\u540e\u4e00\u4e2a\u5de5\u4f5c\u65e5/gi, read: (_m, frame, calendar) => monthEnd(frame, calendar, 1, true) },
  { pattern: /\b(?:the\s+)?end\s+of\s+(?:the|this)\s+month\b|(?:\u672c|\u8fd9\u4e2a?)?\u6708\u5e95/gi, read: (_m, frame, calendar) => monthEnd(frame, calendar, 0, false) },
  { pattern: /\b(?:the\s+)?end\s+of\s+next\s+month\b|\u4e0b\u4e2a?\u6708\u5e95/gi, read: (_m, frame, calendar) => monthEnd(frame, calendar, 1, false) },
  {
    pattern: /\b(?:the\s+)?(?:beginning|start)\s+of\s+next\s+month\b|\u4e0b\u4e2a?\u6708\u521d/gi,
    read: (_m, frame) => { const first = firstOfMonth(frame.today, 1); return choose("the first day of next month", [date(first, longDate(first))]); },
  },
  {
    pattern: new RegExp(`\\bnext\\s+week'?s?\\s+${WEEK_EN}\\b|\\b${WEEK_EN}\\s+(?:of\\s+)?next\\s+week\\b`, "gi"),
    read: (m, frame) => weekday(frame, "weekAfter", day(m[1] ?? m[2])),
  },
  { pattern: new RegExp(`\\b(next|this|coming|last|on)\\s+${WEEK_EN}\\b`, "gi"), read: (m, frame) => weekday(frame, ({ next: "next", this: "this", coming: "coming", last: "last", on: "bare" } as const)[m[1].toLowerCase() as "next"], day(m[2])) },
  { pattern: new RegExp(`\\b${WEEK_EN}\\b`, "gi"), read: (m, frame) => weekday(frame, "bare", day(m[1])) },
  { pattern: new RegExp(`(\u4e0b+)\u4e2a?${ZH_WEEK}`, "g"), read: (m, frame) => weekday(frame, "weekAfter", chineseWeekDay(m[2]), m[1].length) },
  { pattern: new RegExp(`(?:\u672c|\u8fd9\u4e2a?|\u8fd9)${ZH_WEEK}`, "g"), read: (m, frame) => weekday(frame, "inWeek", chineseWeekDay(m[1])) },
  { pattern: new RegExp(`\u4e0a\u4e2a?${ZH_WEEK}`, "g"), read: (m, frame) => weekday(frame, "weekBefore", chineseWeekDay(m[1])) },
  { pattern: new RegExp(ZH_WEEK, "g"), read: (m, frame) => weekday(frame, "bare", chineseWeekDay(m[1])) },
  {
    pattern: /\bnext\s+week\b|\u4e0b(?:\u5468|\u4e2a?\u661f\u671f|\u4e2a?\u793c\u62dc)(?![\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929])/gi,
    read: (_m, frame) => {
      const { startOf, rule } = weeks(frame);
      const start = addDays(startOf(frame.today), 7);
      return choose(`the week after this one (${rule})`, [range(start, addDays(start, 7), `the week of ${longDate(start)}`)]);
    },
  },
  {
    pattern: /\bthis\s+week\b|(?:\u672c|\u8fd9\u4e2a?)(?:\u5468|\u661f\u671f|\u793c\u62dc)(?![\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929])/gi,
    read: (_m, frame) => {
      const { startOf, rule } = weeks(frame);
      const start = startOf(frame.today);
      return choose(`this week (${rule})`, [range(start, addDays(start, 7), `the week of ${longDate(start)}`)]);
    },
  },
  {
    pattern: /\bnext\s+month\b|\u4e0b\u4e2a?\u6708(?![\u5e95\u521d\u6700])/gi,
    read: (_m, frame) => { const start = firstOfMonth(frame.today, 1); return choose("next month", [range(start, firstOfMonth(frame.today, 2), `the month of ${longDate(start)}`)]); },
  },
];

/** A clock time said after a day, or alone: `at 9`, `at 9:30`, `3 pm`, `15:00`, and the Chinese hour with its part of the day. */
const CLOCK = new RegExp([
  `\\s*,?\\s*(?:at\\s+)?(\\d{1,2})(?::(\\d{2}))?\\s*(a\\.?m\\.?|p\\.?m\\.?)(?![a-z])`,
  `\\s*,?\\s*(?:at\\s+)(\\d{1,2})(?::(\\d{2}))?\\b`,
  `\\s*,?\\s*(\\d{1,2}):(\\d{2})\\b`,
  `\\s*(\u65e9\u4e0a|\u4e0a\u5348|\u4e2d\u5348|\u4e0b\u5348|\u665a\u4e0a)?\\s*${ZH_COUNT}\\s*(?:\u70b9|\u9ede|\u65f6)(?:\\s*(\\d{1,2})\\s*\u5206|(\u534a))?`,
].join("|"), "iy");
function clockAt(text: string, at: number): { time: string; end: number; said: string } | undefined {
  CLOCK.lastIndex = at;
  const m = CLOCK.exec(text);
  if (!m) return undefined;
  let hour: number, minute = 0;
  if (m[1] !== undefined) {
    hour = Number(m[1]) % 12 + (/^p/i.test(m[3]) ? 12 : 0);
    minute = Number(m[2] ?? 0);
  } else if (m[4] !== undefined) {
    hour = Number(m[4]); minute = Number(m[5] ?? 0);
  } else if (m[6] !== undefined) {
    hour = Number(m[6]); minute = Number(m[7]);
  } else {
    const count = countOf(m[9]);
    if (count === undefined) return undefined;
    hour = count;
    minute = m[11] ? 30 : Number(m[10] ?? 0);
    // The afternoon and the evening are after noon, so three in the afternoon is 15:00; twelve at midday stays noon.
    if (m[8] && /\u4e0b\u5348|\u665a\u4e0a/.test(m[8]) && hour < 12) hour += 12;
    if (m[8] && /\u4e2d\u5348/.test(m[8]) && hour < 11) hour += 12;
  }
  if (hour > 23 || minute > 59) return undefined;
  return { time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`, end: CLOCK.lastIndex, said: m[0].trim() };
}

/** A day and a clock time as the instant they are in the frame's zone; a time the zone skips or shows twice is asked about. */
function onDay(frame: TimeFrame, time: ITimeService, candidate: TimeReading, clock: string): TimeReading[] {
  if (candidate.value.kind !== "date") return [candidate];
  const local = atTime(candidate.value.date, clock);
  const resolution = time.resolve(local, frame.timeZone);
  const at = (instant: string, local_: string, words: string): TimeReading => ({ value: { kind: "dateTime", local: local_, timeZone: frame.timeZone, instant }, reading: words });
  const shown = `${candidate.reading} at ${clock} in ${frame.timeZone}`;
  if (resolution.kind === "exact") return [at(resolution.instant, local, shown)];
  if (resolution.kind === "repeated") return [at(resolution.earlier.instant, local, `${shown}, the first time (${resolution.earlier.instant})`), at(resolution.later.instant, local, `${shown}, the second time (${resolution.later.instant})`)];
  return [at(resolution.shiftedForward.instant, resolution.shiftedForward.local, `${shown} does not exist there; ${resolution.shiftedForward.local.replace("T", " ")} instead`)];
}

/**
 * Every expression of time in a text, worked out under a frame: what it means, in words, and the typed value, or the
 * readings to ask about. `calendar` is the business calendar the frame names, for working days.
 */
export function readTimes(text: string, frame: TimeFrame, time: ITimeService, calendar?: BusinessCalendarRules): TimeMention[] {
  const found: { start: number; end: number; read: Read }[] = [];
  for (const rule of rules) {
    rule.pattern.lastIndex = 0;
    for (let m = rule.pattern.exec(text); m; m = rule.pattern.exec(text)) {
      const read = rule.read(m, frame, calendar);
      if (read) found.push({ start: m.index, end: m.index + m[0].length, read });
      if (m[0].length === 0) rule.pattern.lastIndex++;
    }
  }
  found.sort((left, right) => left.start - right.start || (right.end - right.start) - (left.end - left.start));
  const kept: typeof found = [];
  for (const entry of found) if (!kept.length || entry.start >= kept[kept.length - 1].end) kept.push(entry);

  const mentions: TimeMention[] = [];
  let covered = 0;
  for (let index = 0; index < kept.length; index++) {
    const entry = kept[index];
    // Clock times said alone, before this day was said, are read on their own.
    mentions.push(...lonelyClocks(text, covered, entry.start, frame, time));
    let { end } = entry;
    let { read } = entry;
    const clock = read.values.length && read.values.every((value) => value.value.kind === "date") ? clockAt(text, end) : undefined;
    if (clock && (index + 1 >= kept.length || clock.end <= kept[index + 1].start)) {
      read = choose(`${read.meaning}, at ${clock.time} in ${frame.timeZone}`, read.values.flatMap((value) => onDay(frame, time, value, clock.time)));
      end = clock.end;
      const value = read.values[0]?.value;
      if (read.values.length === 1 && value?.kind === "dateTime" && value.local.slice(11, 16) !== clock.time) {
        read = { ...read, question: `${clock.time} does not exist on that day in ${frame.timeZone}: is ${value.local.slice(11, 16)} meant?` };
      }
    }
    mentions.push(mention(text, entry.start, end, read));
    covered = end;
  }
  mentions.push(...lonelyClocks(text, covered, text.length, frame, time));
  return mentions;
}

/** A clock time with no day said: today when it is still to come, else asked, today's having passed. */
function lonelyClocks(text: string, from: number, to: number, frame: TimeFrame, time: ITimeService): TimeMention[] {
  const mentions: TimeMention[] = [];
  for (let at = from; at < to; at++) {
    // Only where a word starts, so that 2026 is never read as 20:26.
    if (at > 0 && /[\p{L}\p{N}:]/u.test(text[at - 1]) && !/[\u4e00-\u9fff]/.test(text[at - 1])) continue;
    const clock = clockAt(text, at);
    if (!clock || clock.end > to || !/[:\p{L}\u70b9\u9ede\u65f6]/u.test(clock.said)) continue;
    const start = at + text.slice(at).indexOf(clock.said);
    // Bare "one point" after a word is usually a degree or an aspect. Require a
    // scheduling cue there. An explicit day or part of day is already unambiguous.
    if (/^\u4e00[\u70b9\u9ede]$/.test(clock.said) && start && /\p{Script=Han}/u.test(text[start - 1]) &&
      !/[\u5728\u5230\u4ece\u5f9e\u4e8e\u65bc\u81f3\u7ea6\u7d04\u5b9a\u662f\u4e3a\u70ba]/.test(text[start - 1])) continue;
    const today = onDay(frame, time, date(frame.today, `today, ${longDate(frame.today)}`), clock.time);
    const tomorrow = onDay(frame, time, date(addDays(frame.today, 1), `tomorrow, ${longDate(addDays(frame.today, 1))}`), clock.time);
    const first = today[0].value;
    const ahead = first.kind === "dateTime" && first.instant > frame.now;
    const read = ahead ? choose(`${clock.time} today in ${frame.timeZone}`, today) : choose(`${clock.time} with no day said, and today's has passed`, [...today, ...tomorrow]);
    mentions.push(mention(text, start, clock.end, read));
    at = clock.end - 1;
  }
  return mentions;
}

function mention(text: string, start: number, end: number, read: Read): TimeMention {
  const words = text.slice(start, end).trim();
  const offset = text.slice(start, end).indexOf(words);
  const base = { text: words, start: start + offset, end: start + offset + words.length, meaning: read.meaning };
  if (read.unresolved || !read.values.length) return { ...base, state: "unresolved", question: read.question ?? `What does "${words}" mean here?` };
  if (read.values.length === 1 && !read.question) return { ...base, state: "resolved", value: read.values[0].value };
  return { ...base, state: "ambiguous", candidates: read.values, question: read.question ?? `Which do you mean: ${read.values.map((entry) => entry.reading).join(", or ")}?` };
}

const sameValue = (left: TimeValue, right: TimeValue) => {
  if (left.kind === "dateTime" && right.kind === "dateTime") return left.instant === right.instant;
  if (left.kind === "date" && right.kind === "date") return left.date === right.date;
  if (left.kind === "range" && right.kind === "range") return left.start === right.start && left.end === right.end;
  if (left.kind === "dateTime" && right.kind === "date") return left.local.slice(0, 10) === right.date;
  return false;
};

/**
 * What the person said settles a question about time when it names one of the readings: the date written out, or an
 * expression that reads as exactly one of them. A mention it does not settle stays as it was.
 */
export function clarify(mentions: TimeMention[], said: TimeMention[]): { mentions: TimeMention[]; settled: number } {
  const values = said.flatMap((entry) => entry.state === "resolved" && entry.value ? [entry.value] : []);
  let settled = 0;
  const next = mentions.map((entry) => {
    if (entry.state !== "ambiguous" || !entry.candidates) return entry;
    const matches = entry.candidates.filter((candidate) => values.some((value) => sameValue(candidate.value, value)));
    if (matches.length !== 1) return entry;
    settled++;
    return { ...entry, state: "clarified" as const, value: matches[0].value, meaning: `${entry.meaning}; the person said ${matches[0].reading}` };
  });
  return { mentions: next, settled };
}

/**
 * Whether a call's input names a day or a time as a typed value: what a guess at an ambiguous expression becomes. A
 * call that carries only words, such as a text to summarize, does not decide what the person meant.
 */
export const carriesTime = (input: unknown): boolean => /\d{4}-\d{2}-\d{2}|\b\d{2}:\d{2}(:\d{2})?\b/.test(JSON.stringify(input ?? null));

/** A run's mentions that still wait for the person, as the sentence a refused call gives the model. */
export function waitingFor(mentions: TimeMention[]): string | undefined {
  const pending = mentions.filter(pendingTime);
  if (!pending.length) return undefined;
  return `Nothing that changes anything runs until the person says what they meant by ${pending.map((entry) => `"${entry.text}"`).join(" and ")}. `
    + `${pending.map((entry) => entry.question).join(" ")} Ask them, and do not choose for them.`;
}

/** What a frame and its mentions say, as the lines a run's instructions give the model. */
export function timeBlock(answer: TimeAnswer): string {
  const { frame, mentions } = answer;
  const lines = [
    `Time, as this task reads it${frame.sources.timeZone === "task" || frame.sources.week === "task" ? " (the task named some of it)" : " (from the person's settings)"}:`,
    `- Now: ${frame.now}; today is ${longDate(frame.today)} in ${frame.timeZone}.`,
    `- Weeks start on ${dayName(frame.week.firstDay)}; the first week of a year has at least ${frame.week.minimalDays} days.`,
    `- ${frame.businessCalendar ? `Working days are counted by ${calendarName(frame)}.` : "No business calendar was named: do not count working days; ask which calendar or which date."}`,
    "- Give tools dates and times as typed values: a date as 2026-11-30, a time on a day as 2026-11-30T09:00 with the time zone named, an instant in UTC with Z. Never as words.",
  ];
  for (const entry of mentions) {
    if (entry.state === "resolved" || entry.state === "clarified") lines.push(`- "${entry.text}" is ${JSON.stringify(entry.value)}: ${entry.meaning}.`);
    else if (entry.state === "ambiguous") lines.push(`- "${entry.text}" is ambiguous: ${entry.meaning}. ${entry.question}`);
    else lines.push(`- "${entry.text}" cannot be worked out: ${entry.meaning}. ${entry.question}`);
  }
  if (mentions.some(pendingTime)) lines.push("Before anything that changes something on a day or at a time, ask the person what they meant by the expressions above that are ambiguous or cannot be worked out, and wait for their answer: such calls are refused until they say.");
  return lines.join("\n");
}
