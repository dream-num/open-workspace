import { createHash } from "node:crypto";
import type { ConfigLayer, EffectiveSetting, StoredSettingState } from "@open-workspace/core/configuration";
import type { ResolutionTrace } from "@open-workspace/core/localization";
import { localizationSettingKeys as keys, type LocalizationPreferencesView, type LocalizationResolution } from "@open-workspace/core/localization-settings";
import { deriveContext } from "@open-workspace/intl/context";
import type { ConfigContext, ConfigReader, ConfigurationService } from "@open-workspace/server-core/config/service";
import type { LocalizationSubject } from "@open-workspace/server-core/localization";
import { availableLanguages, fallbackKey, timeZone } from "./settings.ts";

/** The same person may keep different preferences in each organization. */
export function places({ workspace, user }: LocalizationSubject): ConfigContext {
  return { organization: workspace, ...(user ? { user: JSON.stringify([workspace, user]) } : {}) };
}

export const offeredLanguages = (setting: EffectiveSetting) => (setting.value as string[]).filter((tag) => availableLanguages.includes(tag));
const traceSource = (source: ConfigLayer | "device") => source === "default" ? "product" : source === "file" || source === "environment" ? "deployment" : source;
type Skipped = NonNullable<ResolutionTrace["skipped"]>;
const MAX_DERIVED_CONTEXTS = 64;

async function uiLanguage(reader: ConfigReader, at: ConfigContext, setting: EffectiveSetting, choices: string[], policy: EffectiveSetting, fallback: EffectiveSetting) {
  let selected = setting;
  let locked = setting.locked;
  let allowed = choices;
  const skipped: Skipped = [];
  if (!allowed.length) {
    const reason = "The organization and deployment have no interface language in common.";
    const deployment = await reader.resolve(keys.allowedUiLocales);
    selected = await reader.resolve(keys.uiLocale);
    allowed = offeredLanguages(deployment);
    policy = deployment;
    locked = { by: "organization", reason };
    skipped.push({ source: "organization", reason });
  }
  if (!allowed.includes(String(selected.value)) && selected.source === "user") {
    skipped.push({ source: "user", reason: `${selected.value} is not allowed by the organization.` });
    selected = await reader.resolve(keys.uiLocale, { organization: at.organization });
  }
  if (!allowed.includes(String(selected.value)) && selected.source === "organization") {
    skipped.push({ source: "organization", reason: `${selected.value} is outside the allowed languages.` });
    selected = await reader.resolve(keys.uiLocale);
  }
  if (!allowed.includes(String(selected.value))) {
    skipped.push({ source: traceSource(selected.source), reason: `${selected.value} is outside the allowed languages.` });
    selected = allowed.includes(String(fallback.value)) ? fallback : { ...policy, value: allowed[0] };
  }
  return { ...selected, key: keys.uiLocale, locked, skipped };
}

export async function defaultLanguage(configuration: ConfigurationService, organization?: string): Promise<EffectiveSetting> {
  const at = { organization };
  const reader = await configuration.snapshot(at);
  const policy = await reader.resolve(keys.allowedUiLocales, at);
  const setting = await reader.resolve(keys.uiLocale, at);
  const fallback = await reader.resolve(fallbackKey);
  const { skipped: _skipped, ...effective } = await uiLanguage(reader, at, setting, offeredLanguages(policy), policy, fallback);
  return effective;
}

function traceOf(field: "uiLocale" | "formatLocale" | "timeZone", setting: EffectiveSetting, own: StoredSettingState,
  source: ConfigLayer | "device" = setting.source, passed: Skipped = []): ResolutionTrace {
  const locked = setting.locked;
  const skipped = locked && own.value !== undefined ? [...passed, { source: "user", reason: locked.reason }] : passed;
  const reason = locked?.reason ?? skipped[0]?.reason;
  return { field, effectiveValue: setting.value, source: traceSource(source), locked: Boolean(locked),
    ...(own.value !== undefined ? { requestedValue: own.value } : {}), ...(reason ? { fallbackReason: reason } : {}), ...(skipped.length ? { skipped } : {}) };
}

function preference<T>(setting: EffectiveSetting, own: StoredSettingState, value: T, source: ConfigLayer | "device" = setting.source) {
  return { value, source, version: own.version, ...(own.value !== undefined ? { own: own.value as T } : {}), ...(setting.locked ? { locked: setting.locked } : {}) };
}

export function createPreferences(configuration: ConfigurationService) {
  // Reuse runtime-derived fields by their effective values. Each call still reads the policies and their revisions.
  const contexts = new Map<string, ReturnType<typeof deriveContext>>();
  function derive(uiLocale: string, formatLocale: string, timeZone: string) {
    const key = JSON.stringify([uiLocale, formatLocale, timeZone]);
    const cached = contexts.get(key);
    if (cached) return cached;
    const result = deriveContext({ uiLocale, formatLocale, timeZone });
    contexts.set(key, result);
    if (contexts.size > MAX_DERIVED_CONTEXTS) contexts.delete(contexts.keys().next().value!);
    return result;
  }

  return async (subject: LocalizationSubject, deviceTimeZone?: string): Promise<LocalizationPreferencesView & LocalizationResolution> => {
    const at = places(subject);
    const reader = await configuration.snapshot(at);
    const prefs = [keys.uiLocale, keys.formatLocale, keys.timeZone, keys.followDevice] as const;
    const [policy, language, region, zone, follow] = await Promise.all([keys.allowedUiLocales, ...prefs].map((key) => reader.resolve(key, at)));
    const [ownLanguage, ownRegion, ownZone, ownFollow] = await Promise.all(prefs.map((key) => at.user ? reader.stored(key, "user", at) : { version: 0 }));
    const organizationVersions = await Promise.all([keys.allowedUiLocales, ...prefs].map(async (key) => (await reader.stored(key, "organization", at)).version));
    const allowedUiLocales = offeredLanguages(policy);
    const fallback = await reader.resolve(fallbackKey);
    const selected = await uiLanguage(reader, at, language, allowedUiLocales, policy, fallback);
    const deviceZone = deviceTimeZone && follow.value && !zone.locked ? timeZone(deviceTimeZone) : undefined;
    const source = deviceZone ? "device" : zone.source;
    const revision = createHash("sha256").update(JSON.stringify([policy, language, region, zone, follow, fallback, selected.value,
      organizationVersions, ownLanguage.version, ownRegion.version, ownZone.version, ownFollow.version])).digest("hex");
    const derived = derive(String(selected.value), String(region.value), deviceZone ?? String(zone.value));
    const context = Object.freeze({ ...derived.context, configRevision: revision });
    return {
      workspace: subject.workspace, context, allowedUiLocales,
      preferences: {
        uiLocale: preference(selected, ownLanguage, context.uiLocale), formatLocale: preference(region, ownRegion, context.formatLocale),
        timeZone: { ...preference(zone, ownZone, context.timeZone, source), ...(deviceZone ? { configured: String(zone.value) } : {}) },
        followDevice: preference(follow, ownFollow, Boolean(follow.value)),
      },
      trace: [traceOf("uiLocale", selected, ownLanguage, selected.source, selected.skipped), traceOf("formatLocale", region, ownRegion),
        traceOf("timeZone", { ...zone, value: context.timeZone }, ownZone, source), ...derived.trace.map((entry) => ({ ...entry }))],
    };
  };
}
