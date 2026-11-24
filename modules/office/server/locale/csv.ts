import type {
  CsvAssumptions, CsvCell, CsvChoice, CsvChoices, CsvColumn, CsvColumnType, CsvPreview, CsvQuestion,
} from "@open-workspace/core/office-locale";
import { ToolInputError } from "../tools/define.ts";

/*
 * Reading CSV and TSV for an import that can be previewed and explained (G6; GLB-038, GLB-039; GAT-20).
 *
 * Every choice the reading depends on (the encoding, the delimiter, the quote, the decimal and thousands separators,
 * the order of a date's parts, what a leading zero means, whether the first row names the columns, the currency of a
 * shared symbol) is either given by the caller, found in the text, or taken from the caller's format region, and the
 * preview says which and why. What the text leaves open and the region would only guess, 01/02/2026 above all, is
 * asked as a question, and the import is refused until it is answered: a business date is never guessed.
 *
 * A column has one type for all its values. A column of numbers with one "N/A" stays text, and says which value made
 * it so; a code such as 00123 stays text unless the caller says leading zeros are numbers. Text that looks like a
 * formula stays text: an import writes values, never formulas. This is a parser, not a formatter: Intl only tells
 * what a region writes, and never reads a value (GLB-038).
 */

export class CsvError extends ToolInputError {}

/** The first rows a preview shows. */
export const PREVIEW_ROWS = 20;
/** Google Sheets holds 10 million cells in a spreadsheet; one import makes no more than that. */
export const MOST_CELLS = 10_000_000;

const DELIMITERS = ["\t", ";", ",", "|"];
const ENCODINGS = ["utf-8", "utf-16le", "utf-16be", "windows-1252", "iso-8859-1", "gb18030", "gbk", "big5", "shift_jis", "euc-jp", "euc-kr"];
/** Symbols that name one currency, and those several share. */
const SYMBOLS: Record<string, string> = { "€": "EUR", "£": "GBP", "₩": "KRW", "₹": "INR", "₽": "RUB", "₺": "TRY", "₫": "VND", "₪": "ILS" };
const SHARED: Record<string, string[]> = { "$": ["USD", "CAD", "AUD", "NZD", "HKD", "SGD", "MXN"], "¥": ["JPY", "CNY"] };
const CODE = /^[A-Z]{3}$/;

const choice = <T>(value: T, source: CsvChoice<T>["source"], reason: string): CsvChoice<T> => ({ value, source, reason });

/** What a region writes, as far as an import needs: its separators and the order of a date's parts. */
export function regionConventions(region: string) {
  let decimal: "." | "," = ".";
  let group: CsvChoices["thousandsSeparator"] = ",";
  let order: CsvChoices["dateOrder"] = "MDY";
  try {
    const parts = new Intl.NumberFormat(region).formatToParts(12345.6);
    const shown = parts.find((part) => part.type === "decimal")?.value;
    const grouping = parts.find((part) => part.type === "group")?.value;
    decimal = shown === "," || shown === "٫" && false ? "," : shown === "," ? "," : ".";
    group = grouping === "." ? "." : grouping === "," ? "," : grouping === "'" || grouping === "’" ? "'"
      : grouping && /\s/u.test(grouping) ? " " : decimal === "," ? "." : ",";
    const date = new Intl.DateTimeFormat(region, { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "UTC" })
      .formatToParts(Date.UTC(2026, 0, 2)).filter((part) => ["year", "month", "day"].includes(part.type)).map((part) => part.type[0]).join("");
    order = date === "ymd" ? "YMD" : date === "dmy" ? "DMY" : "MDY";
  } catch {
    // A region the runtime does not know keeps the defaults; the preview names the region they are for.
  }
  if (group === decimal) group = decimal === "," ? "." : ",";
  return { decimal, group, order };
}

/** The legacy encoding text from a region is most often in, when it is not UTF-8. */
function legacyEncoding(region: string): string {
  const locale = (() => { try { return new Intl.Locale(region).maximize(); } catch { return undefined; } })();
  if (locale?.language === "zh") return locale.script === "Hant" ? "big5" : "gb18030";
  if (locale?.language === "ja") return "shift_jis";
  if (locale?.language === "ko") return "euc-kr";
  return "windows-1252";
}

function decode(bytes: Uint8Array, given: string | undefined, region: string): { text: string; encoding: CsvChoice<string> } {
  const read = (label: string, start = 0) => new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(bytes.subarray(start));
  if (given !== undefined) {
    const label = given.trim().toLowerCase();
    if (!ENCODINGS.includes(label)) throw new CsvError(`"${given}" is not an encoding this import reads. It reads ${ENCODINGS.join(", ")}.`, { detail: { fields: ["encoding"], allowed: { encoding: ENCODINGS } } });
    const bom = label === "utf-8" && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3
      : label.startsWith("utf-16") && (bytes[0] === 0xff && bytes[1] === 0xfe || bytes[0] === 0xfe && bytes[1] === 0xff) ? 2 : 0;
    try {
      return { text: read(label, bom), encoding: choice(label, "given", "As given.") };
    } catch {
      throw new CsvError(`The file is not valid ${label}. Leave the encoding out to have it found, or give another.`, { detail: { fields: ["encoding"] } });
    }
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { text: read("utf-8", 3), encoding: choice("utf-8", "detected", "The file starts with UTF-8's byte order mark.") };
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: read("utf-16le", 2), encoding: choice("utf-16le", "detected", "The file starts with the byte order mark of UTF-16, little-endian.") };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { text: read("utf-16be", 2), encoding: choice("utf-16be", "detected", "The file starts with the byte order mark of UTF-16, big-endian.") };
  try {
    return { text: read("utf-8"), encoding: choice("utf-8", "detected", "Every byte sequence in the file is valid UTF-8.") };
  } catch {
    const legacy = legacyEncoding(region);
    try {
      return { text: read(legacy), encoding: choice(legacy, "region", `The file is not valid UTF-8, so it is read as ${legacy}, the encoding files from ${region} are most often in. Give another if the text looks wrong.`) };
    } catch {
      throw new CsvError(`The file is neither valid UTF-8 nor valid ${legacy}. Give its encoding.`, { detail: { fields: ["encoding"], allowed: { encoding: ENCODINGS } } });
    }
  }
}

/** Splits text into rows of fields: RFC 4180, with the delimiter and quote character given. */
export function split(text: string, delimiter: string, quote: string, limit = Infinity): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let started = false;
  for (let index = 0; index < text.length && rows.length < limit; index++) {
    const character = text[index];
    if (quoted) {
      if (character === quote) {
        if (text[index + 1] === quote) { field += quote; index++; } else quoted = false;
      } else field += character;
      continue;
    }
    if (character === quote && quote !== "none" && !started) { quoted = true; started = true; continue; }
    if (text.startsWith(delimiter, index)) { row.push(field); field = ""; started = false; index += delimiter.length - 1; continue; }
    if (character === "\r" || character === "\n") {
      if (character === "\r" && text[index + 1] === "\n") index++;
      row.push(field); rows.push(row); row = []; field = ""; started = false;
      continue;
    }
    field += character;
    started = true;
  }
  if ((field !== "" || row.length) && rows.length < limit) { row.push(field); rows.push(row); }
  return rows;
}

function findDelimiter(text: string, quote: string, given: string | undefined, region: { decimal: "." | "," }): CsvChoice<string> {
  if (given !== undefined) {
    if (!given || /[\r\n]/.test(given) || given === quote) throw new CsvError("The delimiter is one or more characters that are not a line break or the quote.", { detail: { fields: ["delimiter"] } });
    return choice(given, "given", "As given.");
  }
  const sample = text.slice(0, 64 * 1024);
  const names: Record<string, string> = { "\t": "tab", ";": "semicolon", ",": "comma", "|": "vertical bar" };
  for (const candidate of DELIMITERS) {
    const rows = split(sample, candidate, quote, 20).filter((row) => row.some((field) => field !== ""));
    const widths = new Set(rows.slice(0, rows.length > 1 && !sample.endsWith("\n") && !sample.endsWith("\r") ? -1 : undefined).map((row) => row.length));
    if (rows.length && widths.size === 1 && [...widths][0] > 1) {
      return choice(candidate, "detected", `Every one of the first ${rows.length} rows has ${[...widths][0]} fields when split at the ${names[candidate]}.`);
    }
  }
  // A file of one column: a separator that does not occur in it, the region's usual one first.
  const usual = region.decimal === "," ? ";" : ",";
  const absent = [usual, ...DELIMITERS].find((candidate) => !split(sample, candidate, quote, 20).some((row) => row.length > 1));
  if (absent) return choice(absent, "detected", `No ${names[absent]} or other separator splits the rows, so the file is read as one column.`);
  return choice(usual, "region", `No separator splits the rows evenly, so they are split at the ${names[usual]}, the separator files from a region that writes decimals after ${region.decimal === "," ? "a comma" : "a point"} use.`);
}

/* Values. */

interface NumberReading { value: number; decimals: number; leadingZero: boolean }

/** A number written with the separators given, or nothing. Exponents, percentages and spaces inside are not numbers here. */
function readNumber(text: string, decimal: "." | ",", group: CsvChoices["thousandsSeparator"]): NumberReading | undefined {
  const match = /^([+-]?)(\d[\d.,'   ]*)$/u.exec(text);
  if (!match) return undefined;
  const body = match[2];
  const at = body.lastIndexOf(decimal);
  const whole = at >= 0 ? body.slice(0, at) : body;
  const fraction = at >= 0 ? body.slice(at + 1) : "";
  if (at >= 0 && !/^\d+$/.test(fraction)) return undefined;
  let digits = whole;
  if (!/^\d+$/.test(whole)) {
    const separator = group === "none" ? undefined : group === " " ? "[   ]" : group === "." ? "\\." : group;
    if (!separator || !new RegExp(`^\\d{1,3}(${separator}\\d{3})+$`, "u").test(whole)) return undefined;
    digits = whole.replace(/\D/g, "");
  }
  const value = Number(`${match[1]}${digits}${fraction ? `.${fraction}` : ""}`);
  return Number.isFinite(value) ? { value, decimals: fraction.length, leadingZero: /^0\d/.test(digits) } : undefined;
}

/** What a written number says about the decimal separator, apart from any choice. */
function separatorEvidence(text: string): "." | "," | "ambiguous" | undefined {
  const body = /^[+-]?(\d[\d.,]*)$/.exec(stripCurrency(text)?.amount ?? text)?.[1];
  if (!body) return undefined;
  const dot = body.lastIndexOf(".");
  const comma = body.lastIndexOf(",");
  if (dot >= 0 && comma >= 0) return dot > comma ? "." : ",";
  const at = Math.max(dot, comma);
  if (at < 0) return undefined;
  const separator = body[at] as "." | ",";
  const occurrences = body.split(separator).length - 1;
  // Two of one separator are groups; one followed by other than three digits is the decimal point.
  if (occurrences > 1) return separator === "." ? "," : ".";
  return body.length - at - 1 === 3 && at > 0 && at <= 3 && !/^0/.test(body) ? "ambiguous" : separator;
}

/** An amount's currency marker and the number beside it. */
function stripCurrency(text: string): { amount: string; marker: string; position: "prefix" | "suffix" } | undefined {
  const match = /^([+-]?)(?:([A-Z]{3})\s?|([^\d\s+-]))\s?([\d.,'   ]*\d)$/u.exec(text)
    ?? /^([+-]?)()()([\d.,'   ]*\d)\s?([A-Z]{3}|[^\d\s.,+-])$/u.exec(text);
  if (!match) return undefined;
  const marker = match[2] || match[3] || match[5];
  if (!marker || !(CODE.test(marker) || SYMBOLS[marker] || SHARED[marker])) return undefined;
  return { amount: `${match[1]}${match[4]}`, marker, position: match[5] ? "suffix" : "prefix" };
}

interface DateReading { year: number; month: number; day: number }
type DateShape = { kind: "date"; orders: CsvChoices["dateOrder"][]; read(order: CsvChoices["dateOrder"]): DateReading | undefined } | { kind: "twoDigitYear" };

const valid = (year: number, month: number, day: number) =>
  month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate() && year >= 1;

/** A date written with numbers alone, and the orders it can be read in. */
function dateShape(text: string): DateShape | undefined {
  const match = /^(\d{1,4})([/.-])(\d{1,2})\2(\d{1,4})\.?$/.exec(text);
  if (!match) return undefined;
  const [first, , second, third] = [match[1], match[2], match[3], match[4]];
  if (first.length === 4) {
    const reading = { year: Number(first), month: Number(second), day: Number(third) };
    return valid(reading.year, reading.month, reading.day) && third.length <= 2 ? { kind: "date", orders: ["YMD"], read: () => reading } : undefined;
  }
  if (third.length === 2 && first.length <= 2) return { kind: "twoDigitYear" };
  if (third.length !== 4) return undefined;
  const year = Number(third);
  const read = (order: CsvChoices["dateOrder"]) => {
    const [day, month] = order === "DMY" ? [Number(first), Number(second)] : [Number(second), Number(first)];
    return order !== "YMD" && valid(year, month, day) ? { year, month, day } : undefined;
  };
  const orders = (["DMY", "MDY"] as const).filter((order) => read(order));
  return orders.length ? { kind: "date", orders, read } : undefined;
}

const iso = ({ year, month, day }: DateReading) => `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

/** A plain date as a serial of the 1900 date system, the one a new workbook has. No time zone takes part. */
export const serial1900 = ({ year, month, day }: DateReading) => (Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 30)) / 86_400_000;

/* The whole reading. */

export interface TypedColumn extends CsvColumn {
  /** For dates and amounts: the number format the cells keep. */
  pattern?: string;
}
export interface CsvReading {
  preview: CsvPreview;
  choices: CsvChoices;
  columns: TypedColumn[];
  /** Every row of values below the header, as imported, column by column. */
  values: (string | number | boolean | null)[][];
}

type Given = Partial<CsvChoices>;

/**
 * Reads the bytes of a CSV or TSV file with the choices given, finding the rest. `region` is the format region of
 * whoever imports, whose conventions fill what the text does not say.
 */
export function readCsv(bytes: Uint8Array, given: Given, region: string): CsvReading {
  const conventions = regionConventions(region);
  const { text, encoding } = decode(bytes, given.encoding, region);
  const quote: CsvChoice<string> = given.quote !== undefined ? choice(given.quote, "given", "As given.") : choice("\"", "default", "Fields may be put in double quotes, as RFC 4180 has it.");
  if (quote.value !== "none" && quote.value.length !== 1) throw new CsvError("The quote is one character, or none.", { detail: { fields: ["quote"] } });
  const delimiter = findDelimiter(text, quote.value, given.delimiter, conventions);
  const all = split(text, delimiter.value, quote.value).filter((row, index, rows) => index < rows.length - 1 || row.some((field) => field !== ""));
  const width = Math.max(0, ...all.map((row) => row.length));
  if (all.length * width > MOST_CELLS) throw new CsvError(`The file has ${all.length * width} cells; one import takes at most ${MOST_CELLS}, as a Google Sheets spreadsheet holds.`);
  const trimmed = all.map((row) => Array.from({ length: width }, (_, column) => (row[column] ?? "").trim()));

  // The decimal separator and the order of dates: what the values say, over the whole file.
  const evidence = { decimal: new Set<"." | ",">(), ambiguousNumbers: [] as { column: number; text: string }[], orders: new Set<string>(), ambiguousDates: [] as { column: number; text: string }[], twoDigitYears: false };
  for (const row of trimmed.slice(0, 50_000)) row.forEach((field, column) => {
    if (!field) return;
    const shape = dateShape(field);
    if (shape?.kind === "twoDigitYear") evidence.twoDigitYears = true;
    else if (shape) {
      if (shape.orders.length === 1) evidence.orders.add(shape.orders[0]);
      else if (shape.read("DMY") && iso(shape.read("DMY")!) !== iso(shape.read("MDY")!)) evidence.ambiguousDates.push({ column, text: field });
      return;
    }
    const seen = separatorEvidence(field);
    if (seen === "ambiguous") evidence.ambiguousNumbers.push({ column, text: field });
    else if (seen) evidence.decimal.add(seen);
  });
  const questions: CsvQuestion[] = [];

  let decimalSeparator: CsvChoice<"." | ",">;
  if (given.decimalSeparator !== undefined) decimalSeparator = choice(given.decimalSeparator, "given", "As given.");
  else if (evidence.decimal.size === 1) {
    const found = [...evidence.decimal][0];
    decimalSeparator = choice(found, "detected", `Numbers in the file such as ${trimmed.flat().find((field) => separatorEvidence(field) === found)} have ${found === "." ? "a point" : "a comma"} before their decimals.`);
  } else {
    decimalSeparator = choice(conventions.decimal, "region", `The region ${region} writes decimals after ${conventions.decimal === "." ? "a point" : "a comma"}.`);
    const open = evidence.decimal.size > 1 ? evidence.ambiguousNumbers.length ? evidence.ambiguousNumbers : [] : evidence.ambiguousNumbers;
    if (evidence.decimal.size > 1 || open.length) {
      const examples = (open.length ? open : trimmed.flat().filter((field) => separatorEvidence(field) !== undefined).map((text) => ({ column: 0, text }))).slice(0, 3);
      questions.push({
        field: "decimalSeparator", column: examples[0]?.column ?? 0, options: [".", ","],
        message: evidence.decimal.size > 1
          ? "Some numbers have a point before their decimals and others a comma. Say which the file uses."
          : `${examples.map(({ text }) => text).join(", ")} can be a number with three decimals or one with a thousands separator. Say which separator marks the decimals.`,
        readings: Object.fromEntries((["." , ","] as const).map((option) => [option, examples.map(({ text }) => String(readNumber(text, option, option === "." ? "," : ".")?.value ?? text))])),
      });
    }
  }
  const thousandsSeparator: CsvChoice<CsvChoices["thousandsSeparator"]> = given.thousandsSeparator !== undefined ? choice(given.thousandsSeparator, "given", "As given.")
    : decimalSeparator.value === conventions.decimal ? choice(conventions.group, "region", `The region ${region} groups thousands with ${conventions.group === " " ? "a space" : `"${conventions.group}"`}.`)
      : choice(decimalSeparator.value === "," ? "." : ",", "detected", "Thousands are grouped with the separator that does not mark decimals.");
  if (thousandsSeparator.value === decimalSeparator.value) throw new CsvError("The thousands separator cannot be the decimal separator.", { detail: { fields: ["thousandsSeparator", "decimalSeparator"] } });

  let dateOrder: CsvChoice<CsvChoices["dateOrder"]>;
  if (given.dateOrder !== undefined) dateOrder = choice(given.dateOrder, "given", "As given.");
  else if (evidence.orders.has("DMY") !== evidence.orders.has("MDY")) {
    const found = evidence.orders.has("DMY") ? "DMY" : "MDY";
    dateOrder = choice(found, "detected", `A date in the file such as ${trimmed.flat().find((field) => { const shape = dateShape(field); return shape?.kind === "date" && shape.orders.length === 1 && shape.orders[0] === found; })} can only be read ${found === "DMY" ? "day first" : "month first"}.`);
  } else {
    dateOrder = choice(conventions.order, "region", `The region ${region} writes dates ${conventions.order === "YMD" ? "year first" : conventions.order === "DMY" ? "day first" : "month first"}.`);
    const conflicting = evidence.orders.has("DMY") && evidence.orders.has("MDY");
    if (evidence.ambiguousDates.length || conflicting) {
      const examples = evidence.ambiguousDates.slice(0, 3);
      questions.push({
        field: "dateOrder", column: examples[0]?.column ?? 0, options: ["DMY", "MDY"],
        message: conflicting ? "Some dates can only be read day first and others only month first. Say which order the file uses."
          : `${examples.map(({ text }) => text).join(", ")} can be read day first or month first. Say which; a date is never guessed.`,
        readings: Object.fromEntries((["DMY", "MDY"] as const).map((order) => [order, examples.map(({ text }) => { const shape = dateShape(text); const read = shape?.kind === "date" ? shape.read(order) : undefined; return read ? iso(read) : text; })])),
      });
    }
  }
  const leadingZeros: CsvChoice<CsvChoices["leadingZeros"]> = given.leadingZeros !== undefined ? choice(given.leadingZeros, "given", "As given.")
    : choice("text", "default", "A value that starts with 0, such as a postal code or an account number, is kept as written.");
  const currencyGiven = given.currency !== undefined ? given.currency.trim().toUpperCase() : undefined;
  if (currencyGiven !== undefined && !CODE.test(currencyGiven)) throw new CsvError(`"${given.currency}" is not an ISO 4217 currency code such as EUR.`, { detail: { fields: ["currency"] } });

  const decimal = decimalSeparator.value;
  const group = thousandsSeparator.value;
  const order = dateOrder.value;
  type Read = { type: CsvColumnType; value: string | number | boolean | null; decimals?: number; currency?: string; marker?: string; position?: "prefix" | "suffix"; leadingZero?: boolean; date?: DateReading };
  const readValue = (field: string): Read => {
    if (field === "") return { type: "empty", value: null };
    if (/^(true|false)$/i.test(field)) return { type: "boolean", value: field.toLowerCase() === "true" };
    const shape = dateShape(field);
    if (shape?.kind === "date") {
      const date = shape.orders.includes("YMD") ? shape.read("YMD") : shape.read(order);
      if (date) return { type: "date", value: serial1900(date), date };
    }
    const number = readNumber(field, decimal, group);
    if (number) return { type: "number", value: number.value, decimals: number.decimals, leadingZero: number.leadingZero };
    const amount = stripCurrency(field);
    const parsed = amount && readNumber(amount.amount, decimal, group);
    if (amount && parsed) {
      const code = CODE.test(amount.marker) ? amount.marker : SYMBOLS[amount.marker] ?? (currencyGiven && SHARED[amount.marker]?.includes(currencyGiven) ? currencyGiven : undefined);
      return { type: "currency", value: parsed.value, decimals: parsed.decimals, currency: code, marker: amount.marker, position: amount.position };
    }
    return { type: "text", value: field };
  };

  const header: CsvChoice<boolean> = given.header !== undefined ? choice(given.header, "given", "As given.")
    : trimmed.length > 1 && trimmed[0].every((field) => readValue(field).type === "text" || field === "")
      && trimmed[0].some((field) => field !== "") && trimmed.slice(1).some((row) => row.some((field) => !["text", "empty"].includes(readValue(field).type)))
      ? choice(true, "detected", "The first row holds names where the rows below hold numbers, dates or amounts.")
      : choice(false, "detected", "The first row holds values like the rows below it.");
  const body = header.value ? trimmed.slice(1) : trimmed;
  const letters = (index: number): string => index < 26 ? String.fromCharCode(65 + index) : letters(Math.floor(index / 26) - 1) + String.fromCharCode(65 + index % 26);

  const reads = body.map((row) => row.map(readValue));
  const columns: TypedColumn[] = Array.from({ length: width }, (_, index) => {
    const name = header.value && trimmed[0][index] ? trimmed[0][index] : letters(index);
    const filled = reads.map((row, line) => ({ read: row[index], line })).filter(({ read }) => read.type !== "empty");
    const at = (line: number) => line + (header.value ? 2 : 1);
    if (!filled.length) return { index, name, type: "empty", reason: "The column has no values." };
    const first = filled[0].read.type;
    const odd = filled.find(({ read }) => read.type !== first);
    if (odd) return { index, name, type: "text", reason: `Row ${at(odd.line)} holds ${body[odd.line][index]}, which is not ${first === "number" ? "a number" : first === "date" ? "a date" : first === "currency" ? "an amount" : first === "boolean" ? "true or false" : "text"} like ${body[filled[0].line][index]} in row ${at(filled[0].line)}, so the column is kept as text.` };
    if (first === "number") {
      const zero = filled.find(({ read }) => read.leadingZero);
      if (zero && leadingZeros.value === "text") return { index, name, type: "text", reason: `${body[zero.line][index]} in row ${at(zero.line)} starts with a zero, which the leading-zeros choice keeps, so the column is kept as text.` };
      return { index, name, type: "number", reason: "Every value is a number written with the decimal and thousands separators chosen." };
    }
    if (first === "date") return { index, name, type: "date", pattern: "yyyy-mm-dd", reason: `Every value is a date, read ${order === "DMY" ? "day first" : order === "MDY" ? "month first" : "year first"} where its order is not plain; dates keep a serial of the 1900 date system and show as year-month-day.` };
    if (first === "currency") {
      const markers = new Set(filled.map(({ read }) => read.marker));
      if (markers.size > 1) return { index, name, type: "text", reason: `The column holds amounts in ${[...markers].join(" and ")}; amounts of different currencies are kept as text, never converted.` };
      const { marker, position } = filled[0].read;
      const code = filled[0].read.currency;
      const decimals = Math.max(...filled.map(({ read }) => read.decimals ?? 0));
      if (!code) {
        const options = SHARED[marker!] ?? [];
        questions.push({
          field: "currency", column: index, options, message: `${marker} in column ${name} stands for more than one currency. Say which one it is.`,
          readings: Object.fromEntries(options.map((option) => [option, filled.slice(0, 3).map(({ read }) => `${option} ${read.value}`)])),
        });
        return { index, name, type: "currency", decimals, reason: `Every value is an amount in ${marker}, whose currency is asked.` };
      }
      const digits = decimals ? `.${"0".repeat(decimals)}` : "";
      const pattern = position === "suffix" ? `#,##0${digits} "${marker}"` : `"${marker}"#,##0${digits}`;
      return { index, name, type: "currency", currency: code, decimals, pattern, reason: `Every value is an amount in ${code}; the number, the currency code and ${decimals} decimals are kept, and nothing is converted.` };
    }
    if (first === "boolean") return { index, name, type: "boolean", reason: "Every value is true or false." };
    const formula = filled.find(({ read }) => /^[=+\-@]/.test(String(read.value)));
    return { index, name, type: "text", reason: formula ? `Text such as ${body[formula.line][index]} in row ${at(formula.line)} is kept as text: an import writes values, never formulas.` : "The values are text." };
  });
  if (evidence.twoDigitYears) columns.forEach((column) => {
    if (column.type === "text" && body.some((row) => dateShape(row[column.index])?.kind === "twoDigitYear")) column.reason = `${column.reason} Dates with two-digit years are kept as text: their century is not written.`;
  });

  const typedValues = reads.map((row, line) => row.map((read, index): string | number | boolean | null => {
    const column = columns[index];
    if (read.type === "empty") return null;
    return column.type === "text" ? body[line][index] : read.value;
  }));
  const rows: CsvCell[][] = typedValues.slice(0, PREVIEW_ROWS).map((row, line) => row.map((value, index) => {
    const column = columns[index];
    const read = reads[line][index];
    const cell: CsvCell = { raw: body[line][index], value, type: value === null ? "empty" : column.type };
    if (column.type === "date" && read.date) cell.display = iso(read.date);
    if (column.type === "currency" && typeof value === "number") cell.display = `${column.currency ?? reads[line][index].marker} ${value}`;
    return cell;
  }));

  const assumptions: CsvAssumptions = {
    encoding, delimiter, quote, decimalSeparator, thousandsSeparator, dateOrder, leadingZeros, header,
    currency: currencyGiven !== undefined ? choice(currencyGiven, "given", "As given.") : choice(undefined, "default", "Amounts are read in the currency their symbol or code names."),
  };
  const choices: CsvChoices = {
    encoding: encoding.value, delimiter: delimiter.value, quote: quote.value, decimalSeparator: decimal, thousandsSeparator: group,
    dateOrder: order, leadingZeros: leadingZeros.value, header: header.value, ...(currencyGiven ? { currency: currencyGiven } : {}),
  };
  return {
    preview: { choices: assumptions, questions, columns: columns.map(({ pattern: _pattern, ...column }) => column), rows, rowCount: body.length },
    choices, columns, values: typedValues,
  };
}
