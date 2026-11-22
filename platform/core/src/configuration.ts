/*
 * Settings (architecture, section 12; CFG-01 to CFG-08). A module declares each of its settings: its type, its
 * default, who may set it, whether it is a limit lower layers may only narrow, and when a change takes effect.
 * The configuration service answers, for a setting and a place, the value in effect with where it comes from,
 * whether it is locked and why, and the version to save against. Shared by the server, which resolves settings,
 * and the page, whose Admin draws a form for each from its definition.
 */

/**
 * Where a setting can be given a value through Admin. The deployment's own values come from its environment. A
 * group's value is set by the organization's administrators or the group's own (W16, decision 0042) and applies to
 * the group's members; a person in several groups gets the strictest of their groups' values.
 */
export type ConfigScope = "organization" | "group" | "installation" | "user";
export const configScopes: readonly ConfigScope[] = ["organization", "group", "installation", "user"];

/** Where a value can come from, in the order they are looked up: a later one overrides an earlier where allowed. */
export const configLayers = ["default", "file", "environment", "organization", "group", "installation", "user"] as const;
export type ConfigLayer = (typeof configLayers)[number];

export type ConfigType = "boolean" | "integer" | "number" | "string" | "enum" | "url" | "list" | "secret";
/** When a change is in effect: at once, when the next task starts, or once the server starts again. */
export type ConfigEffect = "live" | "jobBoundary" | "restart";
export type ConfigValue = boolean | number | string | string[];

export interface ConfigDefinition {
  /** `<module>.<name>`, such as `files.maxUploadMegabytes`. The module's id comes first. */
  key: string;
  /** The version of the setting's meaning; a module that changes it says how old values are read. */
  version: number;
  type: ConfigType;
  /** A few words for the form, and a sentence saying what it does. English; translations are the page's. */
  label: string;
  description: string;
  default?: ConfigValue;
  /** The values of an `enum`. */
  options?: string[];
  /** What the form calls each of an `enum`'s values, in English, where the value itself is a word for programs. */
  optionLabels?: Record<string, string>;
  minimum?: number;
  maximum?: number;
  /**
   * The scopes besides the deployment that may set it. A setting with none is the deployment's alone: it is
   * read from the environment or the deployment file, and Admin shows it without letting anyone change it. A setting
   * set per group is a limit (`narrows`), so that a person in two groups gets the stricter of the two.
   */
  scopes: ConfigScope[];
  /** The deployment's variable, `WORKSPACE_<MODULE>_<NAME>` unless named here. */
  env?: string;
  /**
   * A limit rather than a preference (CFG-04): a lower layer may make it stricter and never looser. A switch may
   * only be turned off, a number only lowered, a list only shortened, and a choice only moved further along its
   * `options`, which a limit lists from the loosest to the strictest. The value in effect is the strictest.
   */
  narrows?: boolean;
  effect: ConfigEffect;
}

/** What the configuration service answers about one setting at one place. */
export interface EffectiveSetting {
  key: string;
  /** The value in effect. A secret's is never given: `set` says whether it has one. */
  value?: ConfigValue;
  set?: boolean;
  source: ConfigLayer;
  /** Where `source` is `group`: the group whose value is in effect. */
  group?: string;
  /** Set by a higher layer so that nothing below may change it, with the reason, and the group where a group locked it. */
  locked?: { by: ConfigLayer; reason: string; group?: string };
  /** A setting that takes effect on restart, changed since this server started. */
  pending?: boolean;
}

/** A value kept at one scope, with the version a change saves against (CFG-07, ADM-05). */
export interface StoredSettingState {
  value?: ConfigValue;
  set?: boolean;
  version: number;
  lock?: string;
  changedBy?: string;
  changedAt?: number;
}

/**
 * How a setting's value in effect came about, layer by layer from the top (WSA-064): what each layer holds, whether it
 * took, and where the walk stopped at a lock. For Admin's "where does this come from" and a program's explanation.
 */
export interface SettingExplanation extends EffectiveSetting {
  layers: {
    layer: ConfigLayer;
    /** For a group's layer, the group. */
    group?: string;
    /** What the layer holds. A secret's is never given. */
    value?: ConfigValue;
    set?: boolean;
    lock?: string;
    /** Whether this layer's value is the one in effect, or narrowed what is. */
    applied: boolean;
    /** Why a value the layer holds did not apply: below a lock, or looser than a limit above it. */
    passed?: "locked" | "looser";
  }[];
}

/** The deployment variable a setting is read from. */
export const envName = (definition: Pick<ConfigDefinition, "key" | "env">) =>
  definition.env ?? `WORKSPACE_${definition.key.replace(/\./g, "_").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase()}`;
