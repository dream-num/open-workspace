import type { ExecutionContext } from "@open-workspace/core/context";
import { FALLBACK_LANGUAGE } from "@open-workspace/core/localization";
import { fallbackChain } from "@open-workspace/intl/negotiate";
import { moduleMessages } from "@open-workspace/server-core/localization";
import type { ModelFeatureDeclaration } from "@open-workspace/server-core/models";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

export const refusalMessages = moduleMessages(english, { "zh-CN": chinese });

export function featureName(feature: ModelFeatureDeclaration, context: ExecutionContext, fallback = feature.name) {
  const locale = context.localization?.uiLocale ?? FALLBACK_LANGUAGE;
  if (feature.translations && locale !== FALLBACK_LANGUAGE) {
    for (const tag of fallbackChain(locale, Object.keys(feature.translations), FALLBACK_LANGUAGE)) {
      const name = feature.translations[tag]?.name;
      if (name) return name;
    }
  }
  return fallback;
}
