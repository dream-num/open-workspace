import { mergeLocales, Univer, type ILocales } from "@univerjs/core";
import { FUniver } from "@univerjs/core/facade";
import { UniverCollaborationPlugin } from "@univerjs-pro/collaboration";
import { UniverLicensePlugin } from "@univerjs-pro/license";
import { UniverDrawingPlugin } from "@univerjs/drawing";
import { UniverRenderEnginePlugin } from "@univerjs/engine-render";
import "@univerjs/design/lib/index.css";
import "@univerjs/ui/lib/index.css";
import type { Locale } from "../i18n";
import { univerLocale } from "./commands";
import { googleTheme } from "./theme";

type LocalePack = { default: ILocales[string] };

/**
 * Creates the Univer instance every Pro product (Base, Board, PDF) starts from, in plugin mode.
 * The order follows the Univer `all-unit` example: the license first, then the plugins the product
 * plugins depend on, so none of them is registered implicitly without its configuration.
 */
export async function createProUniver(locale: Locale, packs: Promise<LocalePack[]>) {
  const type = univerLocale(locale);
  const univer = new Univer({
    theme: googleTheme,
    locale: type,
    locales: { [type]: mergeLocales(...(await packs).map((pack) => pack.default)) },
  });
  univer.registerPlugin(UniverLicensePlugin, { license: import.meta.env.VITE_UNIVER_LICENSE });
  univer.registerPlugin(UniverCollaborationPlugin);
  univer.registerPlugin(UniverRenderEnginePlugin);
  univer.registerPlugin(UniverDrawingPlugin);
  return { univer, newAPI: () => FUniver.newAPI(univer) };
}
