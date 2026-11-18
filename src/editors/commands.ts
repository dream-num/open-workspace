import { ICommandService, LocaleType, type Univer } from "@univerjs/core";
import type { Locale } from "../i18n";
import type { CommandBridge } from "./session";

export function commandBridge(univer: Univer): CommandBridge {
  const service = univer.__getInjector().get(ICommandService);
  return {
    has: (id) => service.hasCommand(id),
    execute: (id, params) => service.executeCommand(id, params),
  };
}

export const univerLocale = (locale: Locale) => locale === "zh-CN" ? LocaleType.ZH_CN : LocaleType.EN_US;
