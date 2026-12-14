import type { ExecutionContext } from "@open-workspace/core/context";
import type { EffectiveSetting } from "@open-workspace/core/configuration";
import { FALLBACK_LANGUAGE, productDefaults, type LocalizationContext } from "@open-workspace/core/localization";
import { deriveContext } from "@open-workspace/intl/context";
import { formatters } from "@open-workspace/intl/format";
import { formatMessage, loadMessageRuntime, type MessageParams } from "@open-workspace/intl/messages";
import { fallbackChain } from "@open-workspace/intl/negotiate";
import { token } from "./module.ts";

export interface LocalizationSubject { workspace: string; user?: string }
export type LocalizationResolver = (subject: LocalizationSubject) => Promise<LocalizationContext>;
export interface LocalizationService {
  resolve: LocalizationResolver;
  defaultLanguage(organization?: string): Promise<EffectiveSetting>;
}
export const LOCALIZATION = token<LocalizationService>("workspace.localization", "the language, format region and time zone of one call");

export const productLocalization = Object.freeze(deriveContext(productDefaults).context);

export const subjectOf = ({ workspace, actor }: Pick<ExecutionContext, "workspace" | "actor">): LocalizationSubject =>
  actor.kind === "system" ? { workspace } : { workspace, user: actor.id };

/** Bind a module's ICU messages to one caller. Missing entries fall back individually, without crossing scripts. */
export function moduleMessages<Key extends string>(source: Record<Key, string>, translations: Record<string, Partial<Record<Key, string>>>) {
  const languages = Object.keys(translations);
  return async (context: Pick<ExecutionContext, "localization">) => {
    const reader = context.localization ?? productLocalization;
    const chain = fallbackChain(reader.uiLocale, languages, FALLBACK_LANGUAGE);
    const display = formatters(reader).messages;
    await loadMessageRuntime();
    return (id: Key, params?: MessageParams) => {
      for (const tag of chain) {
        const pattern = translations[tag]?.[id];
        if (pattern !== undefined) return formatMessage(tag, pattern, params, display);
      }
      return formatMessage(FALLBACK_LANGUAGE, source[id], params, display);
    };
  };
}
