import type { ConfigDefinition, ConfigValue } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";

/*
 * What a setting's value may be, and how a text from the environment becomes one (ENV-02, CFG-07, AT-43). Every
 * type has one stated conversion and anything else is refused with the reason: "false" is false, "" is not set,
 * "12abc" is not a number, and nothing falls back silently to a default.
 */

const truths = new Map([["true", true], ["1", true], ["yes", true], ["on", true], ["false", false], ["0", false], ["no", false], ["off", false]]);

export interface ServerConfigDefinition extends ConfigDefinition {
  /** A module's runtime validation and canonicalization after checking the declared type. */
  normalize?(value: ConfigValue): ConfigValue;
  minimumItems?: number;
  /** Keep the last version when a place clears its value. */
  retainResetVersion?: boolean;
}

/** A variable's text as the setting's value. An empty text means the variable is not set. */
export function fromText(definition: ServerConfigDefinition, raw: string): ConfigValue | undefined {
  const text = raw.trim();
  if (!text) return definition.type === "list" && definition.minimumItems ? check(definition, []) : undefined;
  switch (definition.type) {
    case "boolean": {
      const value = truths.get(text.toLowerCase());
      if (value === undefined) throw new WorkspaceError("invalid_input", `${definition.key} is a switch: write true or false, not "${text}".`);
      return check(definition, value);
    }
    case "integer":
    case "number": {
      const pattern = definition.type === "integer" ? /^-?\d+$/ : /^-?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
      if (!pattern.test(text)) throw new WorkspaceError("invalid_input", `${definition.key} is ${definition.type === "integer" ? "a whole number" : "a number"}, not "${text}".`);
      return check(definition, Number(text));
    }
    case "list":
      return check(definition, text.split(",").map((item) => item.trim()).filter(Boolean));
    default:
      return check(definition, text);
  }
}

/** A value given through Admin or the deployment file, checked against its definition. */
export function check(definition: ServerConfigDefinition, raw: unknown): ConfigValue {
  const value = checkType(definition, raw);
  return definition.normalize?.(value) ?? value;
}

function checkType(definition: ServerConfigDefinition, value: unknown): ConfigValue {
  const refuse = (what: string): never => { throw new WorkspaceError("invalid_input", `${definition.key} ${what}.`); };
  switch (definition.type) {
    case "boolean":
      if (typeof value !== "boolean") refuse("is a switch: true or false");
      return value as boolean;
    case "integer":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) refuse("is a number");
      const number = value as number;
      if (definition.type === "integer" && !Number.isSafeInteger(number)) refuse("is a whole number");
      if (definition.minimum !== undefined && number < definition.minimum) refuse(`is at least ${definition.minimum}`);
      if (definition.maximum !== undefined && number > definition.maximum) refuse(`is at most ${definition.maximum}`);
      return number;
    }
    case "list": {
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) refuse("is a list of names");
      const list = [...new Set((value as string[]).map((item) => item.trim()))];
      if (definition.minimumItems !== undefined && list.length < definition.minimumItems) refuse(`needs at least ${definition.minimumItems} list entries`);
      return list;
    }
    case "enum":
      if (typeof value !== "string" || !definition.options?.includes(value)) refuse(`is one of ${definition.options?.join(", ")}`);
      return value as string;
    case "url": {
      if (typeof value !== "string") refuse("is an address");
      let address: URL | undefined;
      try { address = new URL(value as string); } catch { /* refused below */ }
      if (!address || !/^https?:$/.test(address.protocol)) refuse("is an http or https address");
      return value as string;
    }
    case "string":
    case "secret":
      if (typeof value !== "string" || !value) refuse("is a text");
      return value as string;
  }
}

/**
 * Whether `lower` is as strict as `upper` or stricter, for a setting that only narrows. A choice that narrows lists
 * its options from the loosest to the strictest, such as allowed, ask first, forbidden (decision 0042).
 */
export function within(definition: ConfigDefinition, upper: ConfigValue, lower: ConfigValue): boolean {
  if (definition.type === "boolean") return upper === true || lower === false;
  if (definition.type === "integer" || definition.type === "number") return (lower as number) <= (upper as number);
  if (definition.type === "list") return (lower as string[]).every((item) => (upper as string[]).includes(item));
  if (definition.type === "enum" && definition.options) {
    return definition.options.indexOf(lower as string) >= definition.options.indexOf(upper as string);
  }
  return lower === upper;
}

/**
 * The strictest of several values of a limit, as a person in several groups gets it (WSA-062): a switch off where
 * any is off, the smallest number, what every list allows, the choice furthest along its options. Answers it with
 * the position of the value it came from, or of the first, for a list that none of them holds alone.
 */
export function strictest(definition: ConfigDefinition, values: ConfigValue[]): { value: ConfigValue; from: number } {
  if (definition.type === "list") {
    const lists = values as string[][];
    const value = lists[0].filter((item) => lists.every((list) => list.includes(item)));
    const from = lists.findIndex((list) => list.length === value.length && list.every((item) => value.includes(item)));
    return { value, from: Math.max(from, 0) };
  }
  let from = 0;
  for (let index = 1; index < values.length; index++) {
    if (!within(definition, values[index], values[from])) from = index;
  }
  return { value: values[from], from };
}

/** Which kinds of setting can be a limit. */
export const narrowable = (definition: ConfigDefinition) => ["boolean", "integer", "number", "list", "enum"].includes(definition.type);
