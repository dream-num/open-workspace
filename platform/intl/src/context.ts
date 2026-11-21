import { WorkspaceError } from "@open-workspace/core/errors";
import type {
  Direction, HourCycle, LocaleTag, LocalizationContext, LocalizationPreferences, ResolutionTrace, TimeZoneId, WeekDay,
} from "@open-workspace/core/localization";
import { canonicalize } from "./negotiate.ts";

/*
 * From settings to a context (GLB-008, GLB-013). What decides the layers is modules/localization; this takes the
 * values that won, checks them, and works out what was not set from the format region: the calendar, the
 * numbering system, the hour cycle and the week. Working them out again each time means that changing the region
 * never leaves details behind that came from the old one.
 */

/** Whether the runtime knows a time zone by this id. */
export function isTimeZone(id: string): boolean {
  if (!id || id.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: id });
    return true;
  } catch {
    return false;
  }
}

const rightToLeftScripts = new Set(["Arab", "Hebr", "Thaa", "Syrc", "Nkoo", "Adlm", "Rohg", "Mand", "Samr"]);

/** The direction a language is written in. */
export function directionOf(tag: LocaleTag): Direction {
  const locale = new Intl.Locale(tag) as Intl.Locale & { getTextInfo?(): { direction?: string }; textInfo?: { direction?: string } };
  const info = locale.getTextInfo?.() ?? locale.textInfo;
  if (info?.direction === "rtl" || info?.direction === "ltr") return info.direction;
  return rightToLeftScripts.has(locale.maximize().script ?? "") ? "rtl" : "ltr";
}

interface WeekInfo { firstDay: number; minimalDays: number }
/** The week of a region as CLDR has it, when the runtime can tell. */
function weekOf(tag: LocaleTag): WeekInfo | undefined {
  const locale = new Intl.Locale(tag) as Intl.Locale & { getWeekInfo?(): WeekInfo; weekInfo?: WeekInfo };
  try {
    return locale.getWeekInfo?.() ?? locale.weekInfo;
  } catch {
    return undefined;
  }
}

/** The values that won, before details are worked out. */
export interface ContextInput extends LocalizationPreferences {
  uiLocale: LocaleTag;
  formatLocale: LocaleTag;
  timeZone: TimeZoneId;
  configRevision?: string;
  catalogRevision?: string;
}

function invalid(message: string): never {
  throw new WorkspaceError("invalid_input", message);
}

/**
 * The context for these values, with a trace of every detail that was worked out rather than set. A tag that is
 * not well-formed, a time zone the runtime does not know, or a calendar or numbering system it does not support is
 * refused with the reason; nothing falls back silently to the server's own settings (GLB-060).
 */
export function deriveContext(input: ContextInput): { context: LocalizationContext; trace: ResolutionTrace[] } {
  const uiLocale = canonicalize(input.uiLocale) ?? invalid(`"${input.uiLocale}" is not a language tag.`);
  const formatLocale = canonicalize(input.formatLocale) ?? invalid(`"${input.formatLocale}" is not a language tag.`);
  if (!isTimeZone(input.timeZone)) invalid(`"${input.timeZone}" is not a time zone this server knows.`);
  const supported = (key: "calendar" | "numberingSystem", value: string | undefined) => {
    if (value === undefined) return;
    if (!Intl.supportedValuesOf(key).includes(value)) invalid(`The ${key === "calendar" ? "calendar" : "numbering system"} "${value}" is not supported here.`);
  };
  supported("calendar", input.calendar);
  supported("numberingSystem", input.numberingSystem);

  const trace: ResolutionTrace[] = [];
  const derived = <T>(field: ResolutionTrace["field"], set: T | undefined, worked: T, reason?: string): T => {
    if (set !== undefined) return set;
    trace.push({ field, effectiveValue: worked, source: "derived", locked: false, ...(reason ? { fallbackReason: reason } : {}) });
    return worked;
  };
  const date = new Intl.DateTimeFormat(formatLocale, { timeZone: input.timeZone }).resolvedOptions();
  const hours = new Intl.DateTimeFormat(formatLocale, { hour: "numeric", timeZone: input.timeZone }).resolvedOptions();
  const week = weekOf(formatLocale);
  const context: LocalizationContext = {
    schemaVersion: 1,
    uiLocale,
    formatLocale,
    timeZone: input.timeZone,
    calendar: derived("calendar", input.calendar, date.calendar),
    numberingSystem: derived("numberingSystem", input.numberingSystem, date.numberingSystem),
    hourCycle: derived("hourCycle", input.hourCycle, (hours.hourCycle ?? "h23") as HourCycle),
    firstDayOfWeek: derived("firstDayOfWeek", input.firstDayOfWeek, (week?.firstDay ?? 1) as WeekDay, week ? undefined : "this runtime has no week data; Monday is assumed"),
    minimalDaysInFirstWeek: derived("minimalDaysInFirstWeek", input.minimalDaysInFirstWeek, week?.minimalDays ?? 4, week ? undefined : "this runtime has no week data; ISO 8601's four days are assumed"),
    direction: derived("direction", undefined, directionOf(uiLocale)),
    configRevision: input.configRevision ?? "product",
    catalogRevision: input.catalogRevision ?? "bundled",
  };
  return { context, trace };
}
