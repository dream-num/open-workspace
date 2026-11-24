import type { Instant, LocalDateTime, LocaleTag, PlainDate, PlainTime, TimeZoneId, WeekDay } from "@open-workspace/core/localization";

/*
 * Time as Copilot reads it (G8; GLB-051, GLB-052; docs/design/globalization.md, section 9). "Tomorrow", "next Monday"
 * and "end of the month" mean nothing until a clock, a time zone, a rule for weeks and, for working days, a business
 * calendar say what they mean. A task names all four, fixed when it starts, and every expression of its prompt is
 * worked out into a typed value under them before anything runs. Where an expression can mean two things, both are
 * kept and the person is asked; a call that changes something waits until they said which.
 *
 * Everything here is data for the model and the page: the frame is what the server resolved from the caller's
 * settings and what the task named, never a permission, and it never widens what the caller may do (GLB-052).
 */

/** Where a field of the frame came from: the caller's resolved settings, or the task itself, which named it. */
export type FrameSource = "settings" | "task";

/**
 * The time a task reads expressions in: the clock's instant, the zone, the week rule and the business calendar, each
 * with where it came from, and the version of the context it was resolved from. A task keeps the frame it started
 * with; a task that resumes later still reads its own expressions under it, while what it may do is asked again.
 */
export interface TimeFrame {
  /** The clock's instant when the task started. */
  now: Instant;
  timeZone: TimeZoneId;
  /** The date in `timeZone` at `now`. */
  today: PlainDate;
  /** The week rule: the first day of a week, Monday 1 to Sunday 7, and the days the first week of a year needs. */
  week: { firstDay: WeekDay; minimalDays: number };
  /** The business calendar working days are counted by, at the version read. Absent: none was named. */
  businessCalendar?: { id: string; version: number; name?: string };
  /** The language the task answers in, and the format region dates are shown in to the person. */
  language: LocaleTag;
  formatLocale: LocaleTag;
  sources: { timeZone: FrameSource; week: FrameSource; language: FrameSource };
  /**
   * The task's target document's own settings, where it has them: formulas and dates in it follow these, whoever reads
   * it and wherever they are (GLB-036). The frame does not replace them, and they do not replace the frame.
   */
  document?: { id: string; contentLanguage: LocaleTag; calculationLocale: LocaleTag; calculationTimeZone: TimeZoneId; dateSystem: "1900" | "1904" | null; version: number };
  /** The configuration and the language packs the caller's context was resolved from, and the time zone data: what this frame was worked out with. */
  version: string;
}

/** A value an expression was worked out into: always typed, never a sentence. */
export type TimeValue =
  /** A day, the same everywhere: `2026-11-30`. */
  | { kind: "date"; date: PlainDate }
  /** A time on a day in a zone, and the instant that is. */
  | { kind: "dateTime"; local: LocalDateTime; timeZone: TimeZoneId; instant: Instant }
  /** Several days, from `start` up to `end`, which is not part of it: a week, a month. */
  | { kind: "range"; start: PlainDate; end: PlainDate }
  /** A clock time with no day said. */
  | { kind: "time"; time: PlainTime };

/** One way an ambiguous expression can be read, in words for the person and as a value. */
export interface TimeReading { value: TimeValue; reading: string }

/**
 * An expression found in a text, with what it was worked out into. `resolved`: one value. `ambiguous`: several,
 * and the person says which. `unresolved`: nothing can be worked out without something the task did not name, such as
 * a business calendar for working days. `clarified`: it was ambiguous and the person said which they meant.
 */
export interface TimeMention {
  /** The words as written. */
  text: string;
  /** Where they are in the text, in UTF-16 code units, `end` exclusive. */
  start: number;
  end: number;
  state: "resolved" | "ambiguous" | "unresolved" | "clarified";
  value?: TimeValue;
  /** How it was read, in English for a person and a model: "Monday of the week after this one (weeks start on Sunday)". */
  meaning: string;
  candidates?: TimeReading[];
  /** What to ask the person, when it is ambiguous or unresolved. */
  question?: string;
}

/** What a text says of time, under a frame. */
export interface TimeAnswer { frame: TimeFrame; mentions: TimeMention[] }

/** What a run keeps: the frame it started with and the expressions of its prompt, as they stand now. */
export type RunTime = TimeAnswer;

/** Whether a mention still waits for the person before anything that changes something may run. */
export const pendingTime = (mention: TimeMention) => mention.state === "ambiguous" || mention.state === "unresolved";

/** What a task may name about time, as a program or the page asks (GLB-052): each affects how it reads time, nothing else. */
export interface TimeAsk {
  timeZone?: TimeZoneId;
  firstDayOfWeek?: WeekDay;
  minimalDaysInFirstWeek?: number;
  /** A business calendar by id, at its newest version unless one is named. */
  businessCalendar?: { id: string; version?: number };
}
