/*
 * Settings (architecture, section 12; CFG-01 to CFG-08). A module declares each of its settings: its type, its
 * default, who may set it, whether it is a limit lower layers may only narrow, and when a change takes effect.
 * The configuration service answers, for a setting and a place, the value in effect with where it comes from,
 * whether it is locked and why, and the version to save against. Shared by the server, which resolves settings,
 * and the page, whose Admin draws a form for each from its definition.
 */

/** Where a setting can be given a value through Admin. The deployment's own values come from its environment. */
export type ConfigScope = "installation" | "organization" | "department" | "group" | "user";
export const configScopes: readonly ConfigScope[] = ["installation", "organization", "department", "group", "user"];

/** Where a value can come from, in the order they are looked up: a later one overrides an earlier where allowed. */
export const configLayers = ["default", "file", "environment", "installation", "organization", "department", "group", "user"] as const;
export type ConfigLayer = (typeof configLayers)[number];

export type ConfigType = "boolean" | "integer" | "number" | "string" | "enum" | "url" | "list" | "secret";
/** When a change is in effect: at once, when the next task starts, or once the server starts again. */
export type ConfigEffect = "live" | "jobBoundary" | "restart";
export type ConfigValue = boolean | number | string | string[];

/** A service or module's display name and its translations by language tag (e.g. "zh-CN"). */
export interface ServiceDisplay {
  name: string;
  translations?: Record<string, string>;
}

/** Localized label, description and enum option labels for one setting, in one language. */
export interface SettingTranslation {
  label?: string;
  description?: string;
  options?: Record<string, string>;
}

export interface ConfigDefinition {
  /** `<module>.<name>`, such as `files.maxUploadMegabytes`. The module's id comes first. */
  key: string;
  /** The version of the setting's meaning; a module that changes it says how old values are read. */
  version: number;
  type: ConfigType;
  /** A few words for the form, and a sentence saying what it does. English; translations come from the module's own catalog. */
  label: string;
  description: string;
  default?: ConfigValue;
  /** The values of an enum. A narrowing enum lists its values from strictest to most permissive. */
  options?: string[];
  /** English labels for enum options when they differ from the raw option value. */
  optionLabels?: Record<string, string>;
  /** Localized labels, descriptions and enum option labels, by language tag (e.g. "zh-CN"). */
  translations?: Record<string, SettingTranslation>;
  /** Draw an interval picker for this RRULE string. Until set, it inherits the named integer minute setting. */
  repeatInterval?: { fallbackMinutes: string };
  minimum?: number;
  maximum?: number;
  /**
   * The scopes besides the deployment that may set it. A setting with none is the deployment's alone: it is
   * read from the environment or the deployment file, and Admin shows it without letting anyone change it.
   */
  scopes: ConfigScope[];
  /** The deployment's variable, `WORKSPACE_<MODULE>_<NAME>` unless named here. */
  env?: string;
  /**
   * A limit rather than a preference (CFG-04): a lower layer may make it stricter and never looser. A switch may
   * only be turned off, a number only lowered, a list only shortened. Under decision 0074, IT group exceptions
   * override department values in either direction unless `floor` is set or a layer above locks the setting.
   */
  narrows?: boolean;
  /**
   * For a numeric narrowing setting where larger numbers are stricter/less frequent (such as wake interval minutes
   * where 30 min is less frequent than 10 min), lower layers may only increase the value (>= parent).
   */
  higherIsStricter?: boolean;
  /**
   * A safety floor (decision 0074, DEP-016): no layer below may loosen it — department settings and IT group
   * exceptions included — and across groups the strictest value always wins.
   */
  floor?: boolean;
  effect: ConfigEffect;
}

/** Attaches per-language setting translation catalogs owned by a module to its setting definitions. */
export function translateSettings<T extends ConfigDefinition>(
  definitions: readonly T[],
  catalogs: Readonly<Record<string, Readonly<Record<string, SettingTranslation>>>>,
): T[] {
  return definitions.map((definition) => {
    const merged: Record<string, SettingTranslation> = { ...definition.translations };
    for (const [locale, catalog] of Object.entries(catalogs)) {
      const entry = catalog[definition.key];
      if (!entry) continue;
      const existing = merged[locale];
      merged[locale] = {
        ...existing,
        ...entry,
        ...(existing?.options || entry.options ? { options: { ...existing?.options, ...entry.options } } : {}),
      };
    }
    return Object.keys(merged).length ? { ...definition, translations: merged } : definition;
  });
}

/** What the configuration service answers about one setting at one place. */
export interface EffectiveSetting {
  key: string;
  /** The value in effect. A secret's is never given: `set` says whether it has one. */
  value?: ConfigValue;
  set?: boolean;
  source: ConfigLayer;
  /** Department ID that set the effective value when its source is `department`. */
  sourceDepartment?: string;
  /** Group IDs contributing to the effective value when its source is `group`. */
  sourceGroups?: string[];
  /** 1-based rank in `config.exception.order` when a ranked group exception decided the value. */
  sourceGroupRank?: number;
  /** Set by a higher layer so that nothing below may change it, with the reason. */
  locked?: { by: ConfigLayer; reason: string; departmentId?: string; groupId?: string };
  /** A setting that takes effect on restart, changed since this server started. */
  pending?: boolean;
}

/** Identifies the department for a department-scoped setting in the caller's organization. */
export interface DepartmentSettingTarget { departmentId: string }
export const departmentSettingIdSchema = { type: "string", minLength: 1, description: "The department in the current organization whose settings are being administered." } as const;

/** Identifies the group for a group-scoped IT exception in the caller's organization. */
export interface GroupSettingTarget { groupId: string }
export const groupSettingIdSchema = { type: "string", minLength: 1, description: "The group in the current organization whose IT policy exceptions are being administered." } as const;

/** Administrator-defined precedence order of group exceptions for one setting in an organization (decision 0074). */
export interface GroupExceptionOrder {
  key: string;
  groupIds: string[];
  version: number;
  updatedBy?: string;
  updatedAt?: number;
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

/** The deployment variable a setting is read from. */
export const envName = (definition: Pick<ConfigDefinition, "key" | "env">) =>
  definition.env ?? `WORKSPACE_${definition.key.replace(/\./g, "_").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase()}`;
