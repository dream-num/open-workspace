import { mergeLocales, Univer, type ILocales } from "@univerjs/core";
import { FUniver } from "@univerjs/core/facade";
import { UniverCollaborationPlugin } from "@univerjs-pro/collaboration";
import { UniverExchangeClientPlugin } from "@univerjs-pro/exchange-client";
import { UniverLicensePlugin } from "@univerjs-pro/license";
import { UniverDrawingPlugin } from "@univerjs/drawing";
import { UniverRenderEnginePlugin } from "@univerjs/engine-render";
import "@univerjs/design/lib/index.css";
import "@univerjs/ui/lib/index.css";
import "@univerjs-pro/exchange-client/facade";
import type { Locale } from "../../../platform/client-core/src/i18n";
import { exchangeEndpoints } from "../../../platform/client-core/src/server";
import { univerLocale } from "./commands";
import { license } from "./license";
import { googleTheme } from "./theme";

type LocalePack = { default: ILocales[string] };

/**
 * The shared half of Office import and export in plugin mode; each product adds its own exchange client after it.
 * The routes are the workspace server's, so nothing happens until an import or export is asked for.
 */
export function registerExchangeClient(univer: Univer) {
  univer.registerPlugin(UniverExchangeClientPlugin, exchangeEndpoints());
}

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
  univer.registerPlugin(UniverLicensePlugin, { license });
  univer.registerPlugin(UniverCollaborationPlugin);
  univer.registerPlugin(UniverRenderEnginePlugin);
  univer.registerPlugin(UniverDrawingPlugin);
  registerExchangeClient(univer);
  return { univer, newAPI: () => FUniver.newAPI(univer) };
}
