import type { ConfigValue } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import { catalogModes } from "@open-workspace/core/language-packs";
import { FALLBACK_LANGUAGE, interfaceLanguages, productDefaults } from "@open-workspace/core/localization";
import { localizationSettingKeys as keys } from "@open-workspace/core/localization-settings";
import { isTimeZone } from "@open-workspace/intl/context";
import { canonicalize } from "@open-workspace/intl/negotiate";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";

export const fallbackKey = "localization.fallbackUiLocale";
export const catalogModeKey = "localization.catalogMode";
export const availableLanguages = interfaceLanguages.filter((language) => language.state !== "fallback").map((language) => language.tag);

function languageTag(value: ConfigValue) {
  const tag = canonicalize(String(value));
  if (!tag || tag.length > 64) throw new WorkspaceError("invalid_input", `"${value}" is not a supported language tag.`);
  return tag;
}

export function timeZone(value: ConfigValue) {
  const zone = String(value);
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(zone) || !isTimeZone(zone)) {
    throw new WorkspaceError("invalid_input", `"${zone}" is not a known IANA time zone.`);
  }
  return zone;
}

const preferences = { version: 1, scopes: ["organization", "user"], effect: "live", retainResetVersion: true } satisfies Partial<ServerConfigDefinition>;
const deployment = { version: 1, scopes: [], effect: "restart" } satisfies Partial<ServerConfigDefinition>;

export const settings: ServerConfigDefinition[] = [{
  ...preferences, key: keys.uiLocale, type: "string", env: "WORKSPACE_I18N_DEFAULT_UI_LOCALE", default: productDefaults.uiLocale,
  label: "Interface language", description: "The language of menus and messages.",
  normalize(value) {
    const tag = languageTag(value);
    if (!availableLanguages.includes(tag)) throw new WorkspaceError("invalid_input", `There is no interface pack available for ${tag}.`);
    return tag;
  },
}, {
  ...preferences, key: keys.formatLocale, type: "string", env: "WORKSPACE_I18N_DEFAULT_FORMAT_LOCALE", default: productDefaults.formatLocale,
  label: "Format region", description: "Conventions for numbers, dates and other formatted values.",
  normalize(value) {
    const tag = languageTag(value);
    if (!Intl.DateTimeFormat.supportedLocalesOf(tag).length || !Intl.NumberFormat.supportedLocalesOf(tag).length) {
      throw new WorkspaceError("invalid_input", `The format region ${tag} is not supported here.`);
    }
    return tag;
  },
}, {
  ...preferences, key: keys.timeZone, type: "string", env: "WORKSPACE_TIME_DEFAULT_ZONE", default: productDefaults.timeZone,
  label: "Time zone", description: "The IANA time zone used to display times and as the default for new work.", normalize: timeZone,
}, {
  ...preferences, key: keys.followDevice, type: "boolean", default: false,
  label: "Follow this device", description: "Use the device's time zone for personal display whenever the organization allows it.",
}, {
  ...preferences, key: keys.allowedUiLocales, type: "list", scopes: ["organization"], minimumItems: 1, narrows: true,
  env: "WORKSPACE_I18N_SUPPORTED_UI_LOCALES", default: availableLanguages,
  label: "Available interface languages", description: "The languages people may choose, as a list of language tags.",
  normalize(value) {
    const tags = [...new Set((value as string[]).map(languageTag))];
    for (const tag of tags) {
      if (!interfaceLanguages.some((language) => language.tag === tag)) throw new WorkspaceError("invalid_input", `The workspace does not know interface language ${tag}.`);
    }
    if (!tags.some((tag) => availableLanguages.includes(tag))) throw new WorkspaceError("invalid_input", "At least one language with a usable pack is needed.");
    return tags;
  },
}, {
  ...deployment, key: fallbackKey, type: "string", env: "WORKSPACE_I18N_FALLBACK_UI_LOCALE", default: FALLBACK_LANGUAGE,
  label: "Fallback language", description: "The language used as fallback when a requested interface language is unavailable.",
  normalize(value) {
    const tag = languageTag(value);
    if (!interfaceLanguages.some((language) => language.tag === tag && language.state === "complete")) {
      throw new WorkspaceError("invalid_input", `Fallback language ${tag} needs a complete language pack.`);
    }
    return tag;
  },
}, {
  ...deployment, key: catalogModeKey, type: "enum", env: "WORKSPACE_I18N_CATALOG_MODE", default: "bundled", options: [...catalogModes],
  label: "Language pack source",
  description: "bundled: the language packs shipped with the release, which organizations may override. managed: organizations may also publish packs for languages the release does not translate yet.",
}];
