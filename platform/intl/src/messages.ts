import type { Formatters } from "./format.ts";
import type { LocaleTag } from "@open-workspace/core/localization";

/*
 * Messages (GLB-019, GLB-020). A message is ICU MessageFormat text under a stable id; its arguments, plurals and
 * selections are worked out by FormatJS's `intl-messageformat` in the message's own language. Markup in a message
 * is not interpreted: no translation can inject HTML, script or a component.
 *
 * The formatter loads on its own, before the first message with arguments is shown, so that it stays out of the
 * script every visit starts with. Plain text needs no formatter at all.
 */

export type MessageParams = Record<string, string | number | boolean | Date>;

type Formatter = typeof import("intl-messageformat").IntlMessageFormat;
let Format: Formatter | undefined;

/** Loads the formatter. Awaited once before anything is shown; formatting is synchronous afterwards. */
export async function loadMessageRuntime() {
  Format ??= (await import("intl-messageformat")).IntlMessageFormat;
}

/** Text that ICU would leave exactly as it is: no argument, no quoting, no markup. */
const plain = (source: string) => !/[{}'<]/.test(source);

const LIMIT = 2048;
const compiled = new Map<string, import("intl-messageformat").IntlMessageFormat>();

function formatter(locale: LocaleTag, source: string, display?: Formatters["messages"]) {
  if (!Format) throw new Error("Messages with arguments need the formatter: await loadMessageRuntime() first.");
  const key = `${locale}\u0000${display?.key ?? ""}\u0000${source}`;
  let message = compiled.get(key);
  if (!message) {
    message = new Format(source, locale, undefined, { ignoreTag: true, formatters: display?.formatters });
    compiled.set(key, message);
    if (compiled.size > LIMIT) compiled.delete(compiled.keys().next().value!);
  }
  return message;
}

/** A message in `locale` with its arguments filled in. */
export function formatMessage(locale: LocaleTag, source: string, params?: MessageParams, display?: Formatters["messages"]): string {
  return plain(source) ? source : String(formatter(locale, source, display).format(params));
}

/** Opaque arguments keep their place in the translation. Only the caller decides how to render them. */
export function formatMessageParts<T extends object>(locale: LocaleTag, source: string, params: Record<string, MessageParams[string] | T>, display?: Formatters["messages"]): (string | T)[] {
  return plain(source) ? [source] : formatter(locale, source, display).formatToParts<T>(params).map(part => part.value);
}

/**
 * The two forms of a noun a message may put in a sentence: as it is, and the form English uses inside a sentence,
 * lowercased unless it is an acronym such as PDF. Which one a message uses is its translation's choice.
 */
export function nounParams(noun: string) {
  return { noun, lowerNoun: /^[A-Z]{2}/.test(noun) ? noun : noun.toLowerCase() };
}

/** Arguments that are forms of one value, of which a translation may use any: those of `nounParams`. */
const interchangeable = [["noun", "lowerNoun"]];
const form = (name: string) => interchangeable.find((names) => names.includes(name))?.[0] ?? name;
let parser: typeof import("@formatjs/icu-messageformat-parser") | undefined;

/** The names of the arguments a message uses, or a syntax error. */
export async function argumentsOf(source: string): Promise<Set<string>> {
  // A catalog check should resolve the parser once, even with a custom module loader.
  parser ??= await import("@formatjs/icu-messageformat-parser");
  const { parse, TYPE } = parser;
  const names = new Set<string>();
  type Element = ReturnType<typeof parse>[number];
  const walk = (elements: Element[]) => {
    for (const element of elements) {
      if (element.type === TYPE.literal || element.type === TYPE.pound) continue;
      if (element.type === TYPE.tag) { walk(element.children); continue; }
      names.add(element.value);
      if (element.type === TYPE.plural || element.type === TYPE.select) for (const option of Object.values(element.options)) walk(option.value);
    }
  };
  walk(parse(source, { ignoreTag: true }));
  return names;
}

/**
 * How a translation's arguments differ from its source's, as `-missing +extra`, or nothing when they agree. The forms
 * of one value, such as `noun` and `lowerNoun`, count as one.
 */
export function argumentDifference(wanted: Set<string>, got: Set<string>): string | undefined {
  const forms = (names: Set<string>) => new Set([...names].map(form));
  const missing = [...forms(wanted)].filter((name) => !forms(got).has(name));
  const extra = [...forms(got)].filter((name) => !forms(wanted).has(name));
  return missing.length || extra.length ? [...missing.map((name) => `-${name}`), ...extra.map((name) => `+${name}`)].join(" ") : undefined;
}

/**
 * What is wrong with a translation of a catalog: ids it lacks or has in addition, messages that do not parse, and
 * messages whose arguments differ from the source's. A pack with any of these is refused (GLB-021).
 */
export async function compareCatalogs(source: Record<string, string>, translation: Record<string, string>, complete = true): Promise<string[]> {
  const problems: string[] = [];
  for (const id of Object.keys(translation)) if (!(id in source)) problems.push(`${id}: not in the source catalog`);
  for (const [id, text] of Object.entries(source)) {
    let wanted: Set<string>;
    try {
      wanted = await argumentsOf(text);
    } catch (error) {
      problems.push(`${id}: the source does not parse: ${(error as Error).message}`);
      continue;
    }
    if (!(id in translation)) {
      if (complete) problems.push(`${id}: missing`);
      continue;
    }
    try {
      const difference = argumentDifference(wanted, await argumentsOf(translation[id]));
      if (difference) problems.push(`${id}: arguments differ (${difference})`);
    } catch (error) {
      problems.push(`${id}: does not parse: ${(error as Error).message}`);
    }
  }
  return problems;
}
