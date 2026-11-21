import { ICommandService, IContextService, LocaleType, type Univer } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import type { ITextWatermarkConfig } from "@univerjs/engine-render";
import type { Locale } from "@open-workspace/client-core/i18n";
import type { CommandBridge } from "./session";

export function commandBridge(univer: Univer): CommandBridge {
  const injector = univer.__getInjector();
  const service = injector.get(ICommandService);
  return {
    has: (id) => service.hasCommand(id),
    execute: (id, params) => service.executeCommand(id, params),
    setContext: (key, value) => injector.get(IContextService).setContextValue(key, value),
  };
}

/**
 * The languages whose SDK language packs the editors load: those offered (decision 0009). The other interface
 * languages show the editors in English until their texts are finalized, when their packs are added at once.
 */
export type PackLanguage = "en-US" | "zh-CN";
export const packLanguage = (locale: Locale): PackLanguage => locale === "zh-CN" ? "zh-CN" : "en-US";

/** The SDK's name for a language: its tag without the hyphen, "zh-CN" as `zhCN`. */
export function univerLocale(locale: Locale): LocaleType {
  const type = packLanguage(locale).replace("-", "");
  return (Object.values(LocaleType) as string[]).includes(type) ? type as LocaleType : LocaleType.EN_US;
}

/**
 * The watermark control of a session whose Univer registered `UniverWatermarkPlugin` and imported its Facade.
 * The plugin remembers the last watermark per browser, so the shell applies the file's own value on every mount.
 */
export const watermarkControl = (api: FUniver) => (text: string | undefined) => text
  // The Facade fills every other field (size, color, spacing, rotation) from its defaults.
  ? api.addWatermark(api.Enum.IWatermarkTypeEnum.Text, { content: text } as ITextWatermarkConfig)
  : api.deleteWatermark();
