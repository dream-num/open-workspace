import type { Instant, LocaleTag, TimeZoneId } from "./localization.ts";

/*
 * What page and server share about a document's own locale, imports with a preview and the context of an export
 * (G6; GLB-035 to GLB-042; docs/design/globalization.md, section 7). The Office module serves them as capabilities;
 * these are the shapes the page reads and the ids it calls.
 */

export const officeLocaleCapabilities = {
  get: "office.document.locale.get",
  update: "office.document.locale.update",
  preview: "office.sheet.import.preview",
  import: "office.sheet.import",
  exportGet: "office.export.get",
} as const;

/** The language of content nobody has named: BCP 47's tag for an undetermined language (GLB-035). */
export const UNDETERMINED_LANGUAGE = "und";

/** A workbook's date serial system, as Excel and Univer have them. Serial 0 is 1899-12-31 in one, 1904-01-01 in the other. */
export type DateSystem = "1900" | "1904";

/** Whose localization context a document's settings were taken from when they were fixed. */
export type SettingsOrigin = "owner" | "caller" | "product";

/** A field the installed Univer release does not apply yet: kept and shown, never faked (decision 0009). */
export interface EngineLimit {
  field: "calculationTimeZone" | "calculationLocale" | "contentDirection";
  reason: string;
  /** What brings it: the Univer release, in words, as far as it is known. */
  awaits: string;
}

/**
 * A document's own locale (GLB-035, GLB-036). Fixed when the document is first opened or read, from its owner's
 * context, and changed afterwards only by `office.document.locale.update`, with the version it was read at. Viewing
 * it in another language or time zone changes none of it.
 */
export interface DocumentLocaleSettings {
  id: string;
  kind: string;
  /** What the content is written in, for spelling, word breaking, fonts and accessibility. `und` when unknown. */
  contentLanguage: LocaleTag;
  /** The locale formulas, date parsing and regional text functions are to follow. */
  calculationLocale: LocaleTag;
  /** The zone NOW() and TODAY() are to answer in. Fixed when the settings are; see `engine`. */
  calculationTimeZone: TimeZoneId;
  /** A workbook's date system, as the workbook itself records it. `null` for what is not a workbook. */
  dateSystem: DateSystem | null;
  version: number;
  origin: SettingsOrigin;
  updatedAt: number;
  updatedBy: string;
  /** What the last import into this document assumed and was told, when it was made by one. */
  imported?: CsvImportRecord;
  /** What of these the installed editors and engine do not apply yet, with the reason. */
  engine: EngineLimit[];
}

export interface DocumentLocaleUpdate {
  id: string;
  expectedVersion: number;
  contentLanguage?: LocaleTag;
  calculationLocale?: LocaleTag;
  calculationTimeZone?: TimeZoneId;
}

/** How an import reads text: each choice is given by the caller, found in the text, or taken from the region. */
export interface CsvChoices {
  encoding: string;
  delimiter: string;
  /** The quote character, or `none`. */
  quote: string;
  decimalSeparator: "." | ",";
  thousandsSeparator: "," | "." | " " | "'" | "none";
  /** The order of the parts of a date written with numbers alone, such as 01/02/2026. */
  dateOrder: "YMD" | "DMY" | "MDY";
  /** `text` keeps 00123 as written; `number` reads it as 123. */
  leadingZeros: "text" | "number";
  /** Whether the first row names the columns. */
  header: boolean;
  /** The ISO 4217 code a symbol that several currencies share (`$`, `¥`) stands for. */
  currency?: string;
}

export type CsvChoiceSource = "given" | "detected" | "region" | "default";
export interface CsvChoice<T> { value: T; source: CsvChoiceSource; reason: string }
export type CsvAssumptions = { [K in keyof CsvChoices]-?: CsvChoice<CsvChoices[K] | undefined> };

/** Something the text leaves open that only the person can settle; an import is refused until it is answered. */
export interface CsvQuestion {
  field: "dateOrder" | "decimalSeparator" | "currency";
  column: number;
  message: string;
  options: string[];
  /** What the column's first values would become under each option. */
  readings: Record<string, string[]>;
}

export type CsvColumnType = "empty" | "text" | "number" | "currency" | "date" | "boolean";
export interface CsvColumn {
  index: number;
  name: string;
  type: CsvColumnType;
  /** Why this type, in words. */
  reason: string;
  /** For amounts: the ISO 4217 code and the decimals seen, kept on the cells' format (GLB-039). */
  currency?: string;
  decimals?: number;
}

export interface CsvCell { raw: string; value: string | number | boolean | null; type: CsvColumnType; display?: string }

export interface CsvPreview {
  choices: CsvAssumptions;
  questions: CsvQuestion[];
  columns: CsvColumn[];
  /** The first rows as they would be imported. */
  rows: CsvCell[][];
  rowCount: number;
}

/** What a finished import kept on the document it made: the choices it read with and the columns it found. */
export interface CsvImportRecord {
  choices: CsvChoices;
  sources: Record<string, CsvChoiceSource>;
  columns: CsvColumn[];
  rowCount: number;
  formatLocale: LocaleTag;
  importedAt: number;
  importedBy: string;
}

/**
 * What an export was made with (GLB-041, GLB-043): fixed when it is first run for its task and kept, so that a
 * retried task makes the same file, and traceable from the file it made.
 */
export interface ExportContext {
  task: string | null;
  source: string;
  kind: string;
  format: string;
  /** The content revision of the document that was converted. */
  revision: number;
  file: string | null;
  uiLocale: LocaleTag;
  formatLocale: LocaleTag;
  timeZone: TimeZoneId;
  contentLanguage: LocaleTag;
  calculationLocale: LocaleTag;
  calculationTimeZone: TimeZoneId;
  dateSystem: DateSystem | null;
  /** No template takes part in an export yet; the field is kept for the one that will. */
  template: string | null;
  /** The converter and what it draws text with. */
  converter: { name: string; version: string };
  fonts: { provider: string; sets: { family: string; version: string; scripts: string[] }[] };
  exportedBy: { id: string; name: string };
  askedAt: Instant;
}
