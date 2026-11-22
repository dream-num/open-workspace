import type { JsonSchema } from "./capability.ts";

/*
 * Who reads in which language, with which conventions, at which time (docs/design/globalization.md). Four settings
 * are kept apart and none is guessed from another (GLB-001): the interface language, the format region (what
 * Univer calls `region`), the time zone and the deployment region. This file holds the shapes they travel in;
 * platform/intl holds what works with them, and modules/localization decides which values apply.
 *
 * Tags are BCP 47 (`zh-TW`, never a country code for a language) and time zones IANA ids (`Asia/Tokyo`). Every
 * shape has a JSON Schema beside it, because a type alone checks nothing on the wire (GLB-007).
 */

/** A BCP 47 language tag, canonical: `en-US`, `zh-Hant-HK`. */
export type LocaleTag = string;
/** An IANA time zone id: `UTC`, `Asia/Tokyo`, `America/New_York`. */
export type TimeZoneId = string;
/** Monday is 1, Sunday 7, as ISO 8601 and Temporal count. */
export type WeekDay = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type HourCycle = "h11" | "h12" | "h23" | "h24";
export type Direction = "ltr" | "rtl";

/**
 * How far a language's texts go. `complete`: every message translated and reviewed by a person. `partial`: some
 * are, the rest fall back. `fallback`: none yet; everything shows in the fallback language (GLB-024).
 */
export type TranslationState = "complete" | "partial" | "fallback";

export interface InterfaceLanguage {
  tag: LocaleTag;
  /** The language's own name for itself, as a language menu shows it. */
  name: string;
  direction: Direction;
  /** What the workspace's own texts have in this language. Univer's packs are Univer's (decision 0009). */
  state: TranslationState;
}

/**
 * The interface languages: Univer's, so that a page and the editor in it always speak the same one (decision
 * 0009). English and Simplified Chinese come first; the others are in place and show English until their texts
 * are finalized, all at once. A language is offered in the menus only when its state is not `fallback`.
 */
export const interfaceLanguages: readonly InterfaceLanguage[] = [
  { tag: "en-US", name: "English", direction: "ltr", state: "complete" },
  { tag: "zh-CN", name: "简体中文", direction: "ltr", state: "complete" },
  { tag: "zh-TW", name: "繁體中文", direction: "ltr", state: "fallback" },
  { tag: "zh-HK", name: "繁體中文（香港）", direction: "ltr", state: "fallback" },
  { tag: "ja-JP", name: "日本語", direction: "ltr", state: "fallback" },
  { tag: "ko-KR", name: "한국어", direction: "ltr", state: "fallback" },
  { tag: "fr-FR", name: "Français", direction: "ltr", state: "fallback" },
  { tag: "de-DE", name: "Deutsch", direction: "ltr", state: "fallback" },
  { tag: "es-ES", name: "Español", direction: "ltr", state: "fallback" },
  { tag: "ca-ES", name: "Català", direction: "ltr", state: "fallback" },
  { tag: "it-IT", name: "Italiano", direction: "ltr", state: "fallback" },
  { tag: "pt-BR", name: "Português (Brasil)", direction: "ltr", state: "fallback" },
  { tag: "ru-RU", name: "Русский", direction: "ltr", state: "fallback" },
  { tag: "pl-PL", name: "Polski", direction: "ltr", state: "fallback" },
  { tag: "sk-SK", name: "Slovenčina", direction: "ltr", state: "fallback" },
  { tag: "id-ID", name: "Bahasa Indonesia", direction: "ltr", state: "fallback" },
  { tag: "vi-VN", name: "Tiếng Việt", direction: "ltr", state: "fallback" },
  { tag: "ar-SA", name: "العربية", direction: "rtl", state: "fallback" },
  { tag: "fa-IR", name: "فارسی", direction: "rtl", state: "fallback" },
];

/** The last language of every fallback chain. Its texts are complete by definition: they are the defaults. */
export const FALLBACK_LANGUAGE: LocaleTag = "en-US";

/** The product's own defaults, the bottom layer of every resolution (GLB-013). */
export const productDefaults = { uiLocale: "en-US", formatLocale: "en-US", timeZone: "UTC" } as const;

/** What a person or an administrator set. A field left out is inherited, which is not the same as set (GLB-013). */
export interface LocalizationPreferences {
  uiLocale?: LocaleTag;
  formatLocale?: LocaleTag;
  timeZone?: TimeZoneId;
  calendar?: string;
  numberingSystem?: string;
  hourCycle?: HourCycle;
  firstDayOfWeek?: WeekDay;
  minimalDaysInFirstWeek?: number;
}

/**
 * What the layers resolve to, for one request, session or task (GLB-008). It is immutable and passed along;
 * no service keeps one. The two revisions say which configuration and which language packs it came from.
 */
export interface LocalizationContext {
  schemaVersion: 1;
  uiLocale: LocaleTag;
  formatLocale: LocaleTag;
  timeZone: TimeZoneId;
  calendar: string;
  numberingSystem: string;
  hourCycle: HourCycle;
  firstDayOfWeek: WeekDay;
  minimalDaysInFirstWeek: number;
  direction: Direction;
  configRevision: string;
  catalogRevision: string;
}

/** Where one field's value came from, and why it is not what was asked for when it is not. */
export interface ResolutionTrace {
  field: keyof LocalizationPreferences | "direction";
  requestedValue?: unknown;
  effectiveValue: unknown;
  /** `user`, `installation`, `organization`, `deployment`, `product`, or `derived` from the format region. */
  source: string;
  locked: boolean;
  fallbackReason?: string;
  /** Layers the resolver passed over, such as a personal language the organization disallowed. */
  skipped?: { source: string; reason: string }[];
}

/** A message to show, by id, with typed parameters; never a sentence put together from pieces (GLB-019). */
export interface MessageDescriptor {
  id: string;
  params?: Record<string, string | number | boolean>;
}

/*
 * Time on the wire (GLB-027): five kinds, each its own type and schema. An instant is a point in time, always
 * in UTC with a `Z`. A plain date is a day that is the same day everywhere: a birthday, an all-day event. A plain
 * time is a clock time without a day. A local date-time has no zone yet. A zoned schedule is a local time in a
 * zone with a rule for repeating and for the hours daylight saving time skips or repeats.
 */
export type Instant = string;
export type PlainDate = string;
export type PlainTime = string;
export type LocalDateTime = string;

/** What to do with a local time that does not exist (skipped) or happens twice (repeated) in a zone (GLB-030). */
export interface DstPolicy {
  skipped: "skip" | "shiftForward" | "reject";
  repeated: "earlier" | "later" | "reject";
}
/** The defaults for automation: a skipped time is skipped, a repeated one runs at the earlier of the two. */
export const automationDstPolicy: DstPolicy = { skipped: "skip", repeated: "earlier" };

export interface ZonedSchedule {
  start: LocalDateTime;
  timeZone: TimeZoneId;
  /** An RFC 5545 recurrence rule without `DTSTART`, such as `FREQ=WEEKLY;BYDAY=MO`. */
  recurrence?: string;
  dst: DstPolicy;
}

const tag = { type: "string", minLength: 2, maxLength: 64, pattern: "^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$" };
const zone = { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_+\\-]+(/[A-Za-z0-9_+\\-]+)*$" };
const weekDay = { type: "integer", minimum: 1, maximum: 7, examples: [7] };
const hourCycle = { type: "string", enum: ["h11", "h12", "h23", "h24"], examples: ["h12"] };

export const localeTagSchema: JsonSchema = { ...tag, examples: ["en-US"], description: "A BCP 47 language tag, such as en-US or zh-Hant-HK." };
export const timeZoneSchema: JsonSchema = { ...zone, examples: ["UTC"], description: "An IANA time zone id, such as UTC or Asia/Tokyo." };
export const instantSchema: JsonSchema = {
  type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,9})?Z$",
  description: "A point in time in UTC, such as 2026-11-20T03:00:00.000Z.",
};
export const plainDateSchema: JsonSchema = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "A calendar date, such as 2026-11-20." };
export const plainTimeSchema: JsonSchema = { type: "string", pattern: "^\\d{2}:\\d{2}(:\\d{2}(\\.\\d{1,9})?)?$", description: "A clock time without a date, such as 09:00." };
export const localDateTimeSchema: JsonSchema = {
  type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(:\\d{2}(\\.\\d{1,9})?)?$",
  description: "A date and a clock time without a time zone, such as 2026-11-20T09:00.",
};
export const dstPolicySchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["skipped", "repeated"],
  properties: { skipped: { type: "string", enum: ["skip", "shiftForward", "reject"] }, repeated: { type: "string", enum: ["earlier", "later", "reject"] } },
};
export const zonedScheduleSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["start", "timeZone", "dst"],
  properties: { start: localDateTimeSchema, timeZone: timeZoneSchema, recurrence: { type: "string", maxLength: 1024 }, dst: dstPolicySchema },
};
const preferenceProperties = {
  uiLocale: localeTagSchema, formatLocale: localeTagSchema, timeZone: timeZoneSchema,
  calendar: { type: "string", maxLength: 32 }, numberingSystem: { type: "string", maxLength: 32 },
  hourCycle, firstDayOfWeek: weekDay, minimalDaysInFirstWeek: { type: "integer", minimum: 1, maximum: 7 },
} satisfies Record<keyof LocalizationPreferences, JsonSchema>;
export const localizationPreferencesSchema: JsonSchema = { type: "object", additionalProperties: false, properties: preferenceProperties };
export const localizationContextSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["schemaVersion", "uiLocale", "formatLocale", "timeZone", "calendar", "numberingSystem", "hourCycle", "firstDayOfWeek", "minimalDaysInFirstWeek", "direction", "configRevision", "catalogRevision"],
  properties: {
    schemaVersion: { const: 1 }, uiLocale: localeTagSchema, formatLocale: localeTagSchema, timeZone: timeZoneSchema,
    calendar: { type: "string", examples: ["gregory"] }, numberingSystem: { type: "string", examples: ["latn"] }, hourCycle, firstDayOfWeek: weekDay,
    minimalDaysInFirstWeek: { type: "integer", minimum: 1, maximum: 7 }, direction: { type: "string", enum: ["ltr", "rtl"] },
    configRevision: { type: "string" }, catalogRevision: { type: "string" },
  },
};

export const resolutionTraceSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["field", "effectiveValue", "source", "locked"],
  examples: [{ field: "uiLocale", effectiveValue: "en-US", source: "product", locked: false }],
  properties: {
    field: { enum: [...Object.keys(preferenceProperties), "direction"] },
    requestedValue: {}, effectiveValue: {}, source: { type: "string" }, locked: { type: "boolean" },
    fallbackReason: { type: "string" },
    skipped: {
      type: "array", items: {
        type: "object", additionalProperties: false, required: ["source", "reason"],
        properties: { source: { type: "string" }, reason: { type: "string" } },
      },
    },
  },
};
