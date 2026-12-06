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
  /**
   * When multiple group overrides apply with no explicit `config.exception.order` ranking them,
   * resolve deterministically by picking the strictest value (`within`), while still permitting
   * organization, department, and ranked group overrides in either direction.
   */
  restrictiveUnorderedGroups?: boolean;
  /**
   * For a safety-floor setting (`floor: true`) whose code default is conservative (such as `"pending"`),
   * allows an organization administrator to choose a looser value when no deployment file, environment,
   * or installation value was configured. Departments, groups, and users may still ONLY narrow.
   */
  organizationMayLoosenDefault?: boolean;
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

/** Whether `lower` is as strict as `upper` or stricter, for a setting that only narrows. */
export function within(definition: ConfigDefinition, upper: ConfigValue, lower: ConfigValue): boolean {
  if (definition.type === "boolean") return upper === true || lower === false;
  if (definition.type === "integer" || definition.type === "number") {
    return definition.higherIsStricter ? (lower as number) >= (upper as number) : (lower as number) <= (upper as number);
  }
  if (definition.type === "list") return (lower as string[]).every((item) => (upper as string[]).includes(item));
  if (definition.type === "enum" && definition.options) {
    const index = definition.options.indexOf(lower as string);
    return index >= 0 && index <= definition.options.indexOf(upper as string);
  }
  return lower === upper;
}

/** Which kinds of setting can be a limit. */
export const narrowable = (definition: ConfigDefinition) => ["boolean", "integer", "number", "list"].includes(definition.type)
  || (definition.type === "enum" && Boolean(definition.options?.length) && new Set(definition.options).size === definition.options!.length);
