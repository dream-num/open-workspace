import type { CapabilityDefinition, JsonSchema } from "./capability.ts";
import { configLayers, type EffectiveSetting } from "./configuration.ts";
import type { EventDefinition } from "./event.ts";
import {
  localeTagSchema, localizationContextSchema, resolutionTraceSchema, timeZoneSchema,
  type LocaleTag, type LocalizationContext, type LocalizationPreferences, type ResolutionTrace, type TimeZoneId,
} from "./localization.ts";

export const localizationSettingKeys = {
  uiLocale: "localization.uiLocale",
  formatLocale: "localization.formatLocale",
  timeZone: "localization.timeZone",
  followDevice: "localization.followDevice",
  allowedUiLocales: "localization.allowedUiLocales",
} as const;

type PreferenceValues = Required<Pick<LocalizationPreferences, "uiLocale" | "formatLocale" | "timeZone">> & { followDevice: boolean };

interface PreferenceState<T> {
  value: T;
  source: EffectiveSetting["source"] | "device";
  own?: T;
  /** The configured value when the device supplies the value in use. */
  configured?: T;
  /** The version of this scope's last write, including a reset. Zero before its first write. */
  version: number;
  locked?: EffectiveSetting["locked"];
}

export interface LocalizationPreferencesView {
  workspace: string;
  context: LocalizationContext;
  preferences: { [K in keyof PreferenceValues]: PreferenceState<PreferenceValues[K]> };
  allowedUiLocales: LocaleTag[];
}

export interface LocalizationResolution {
  context: LocalizationContext;
  trace: ResolutionTrace[];
}

/** The current device's zone applies to personal display when the saved mode is on. */
export interface LocalizationPreferencesInput {
  deviceTimeZone?: TimeZoneId;
  /** Lets a client refuse a call if another tab switched its session to a different organization. */
  expectedWorkspace?: string;
}

export interface LocalizationPreferencesUpdate extends LocalizationPreferencesInput {
  /** The fields to save together in the caller's organization. Omitted fields retain their own values. */
  changes: { [K in keyof PreferenceValues]?: { value: PreferenceValues[K]; expectedVersion: number } };
}

export interface LocalizationPreferencesReset extends LocalizationPreferencesInput {
  /** Only these overrides are removed. Each entry gives the version the caller read. */
  expectedVersions: Partial<Record<keyof PreferenceValues, number>>;
}

export interface LocalizationPreferencesChanged {
  scope: "user" | "organization";
  /** Settings changed by one save, with their resulting versions. */
  versions: Partial<Record<keyof typeof localizationSettingKeys, number>>;
}

const preferenceValues = {
  uiLocale: localeTagSchema, formatLocale: localeTagSchema, timeZone: timeZoneSchema, followDevice: { type: "boolean" },
} satisfies Record<keyof PreferenceValues, JsonSchema>;
const version = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const allowedUiLocales = { type: "array", items: localeTagSchema, uniqueItems: true };
const fields = (describe: (value: JsonSchema) => JsonSchema) =>
  Object.fromEntries(Object.entries(preferenceValues).map(([field, value]) => [field, describe(value)]));

const preferenceState = (value: JsonSchema): JsonSchema => ({
  type: "object", additionalProperties: false, required: ["value", "source", "version"],
  properties: {
    value, own: value, configured: value, version, source: { enum: [...configLayers, "device"] },
    locked: {
      type: "object", additionalProperties: false, required: ["by", "reason"],
      properties: { by: { enum: configLayers }, reason: { type: "string" } },
    },
  },
});
const viewSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["workspace", "context", "preferences", "allowedUiLocales"],
  properties: {
    workspace: { type: "string" }, context: localizationContextSchema, allowedUiLocales,
    preferences: {
      type: "object", additionalProperties: false, required: Object.keys(preferenceValues), properties: fields(preferenceState),
    },
  },
};
const requestOptions = { deviceTimeZone: timeZoneSchema, expectedWorkspace: { type: "string", minLength: 1, maxLength: 128 } };
const readInput = { type: "object", additionalProperties: false, properties: requestOptions } as const;
const common = { version: 1, module: "localization", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
const query = { ...common, kind: "query", effect: "none", requires: { scopes: ["read"] }, idempotent: true } as const;
const command = { ...common, kind: "command", effect: "write", requires: { scopes: ["write"] }, idempotent: false } as const;

export const localizationPreferencesCapabilities = {
  get: {
    ...query, id: "localization.preferences.get", acts: [{ act: "read", resource: "localization.preferences" }],
    description: "Shows the caller's effective language, formats and time zone, their own settings and versions, and which interface languages the organization allows.",
    input: readInput, output: viewSchema,
  },
  update: {
    ...command, id: "localization.preferences.update", acts: [{ act: "edit", resource: "localization.preferences" }],
    description: "Saves the caller's language and region preferences in the current organization as one change. Each field gives the version that was read. A conflict, lock or invalid value refuses the whole change.",
    input: {
      type: "object", additionalProperties: false, required: ["changes"],
      properties: {
        ...requestOptions,
        changes: {
          type: "object", minProperties: 1, additionalProperties: false,
          properties: fields((value) => ({
            type: "object", additionalProperties: false, required: ["value", "expectedVersion"], properties: { value, expectedVersion: version },
          })),
        },
      },
    },
    output: viewSchema,
  },
  reset: {
    ...command, id: "localization.preferences.reset", acts: [{ act: "restore", resource: "localization.preferences" }],
    description: "Clears the selected personal overrides in the current organization so each field inherits again. Give the version that was read for each field being reset.",
    input: {
      type: "object", additionalProperties: false, required: ["expectedVersions"],
      properties: {
        ...requestOptions,
        expectedVersions: { type: "object", minProperties: 1, additionalProperties: false, properties: fields(() => version) },
      },
    },
    output: viewSchema,
  },
  explain: {
    ...query, id: "localization.resolution.explain", acts: [{ act: "read", resource: "localization.preferences" }],
    description: "Explains how the caller's localization context was resolved, including the source of each value and why other layers were passed over.",
    input: readInput,
    output: {
      type: "object", additionalProperties: false, required: ["context", "trace"],
      properties: { context: localizationContextSchema, trace: { type: "array", items: resolutionTraceSchema } },
    },
  },
} as const satisfies Record<string, CapabilityDefinition>;

export const localizationPreferencesChanged: EventDefinition = {
  type: "localization.preferences.changed", version: 1,
  description: "Personal or organization language and region settings changed. The versions identify which settings to read again.",
  data: {
    type: "object", additionalProperties: false, required: ["scope", "versions"],
    properties: {
      scope: { enum: ["user", "organization"] },
      versions: {
        type: "object", minProperties: 1, additionalProperties: false,
        properties: Object.fromEntries(Object.keys(localizationSettingKeys).map((key) => [key, { ...version, minimum: 1 }])),
      },
    },
  },
};
