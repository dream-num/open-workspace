import { IAuthzIoService, IImageIoService, IMentionIOService, IUndoRedoService, mergeLocales, Univer, type ILocales } from "@univerjs/core";
import { FUniver } from "@univerjs/core/facade";
import { UniverCollaborationPlugin } from "@univerjs-pro/collaboration";
import { UniverExchangeClientPlugin } from "@univerjs-pro/exchange-client";
import { UniverLicensePlugin } from "@univerjs-pro/license";
import { UniverDrawingPlugin } from "@univerjs/drawing";
import { UniverRenderEnginePlugin } from "@univerjs/engine-render";
import "@univerjs/design/lib/index.css";
import "@univerjs/ui/lib/index.css";
import "@univerjs/ui/facade";
import "@univerjs-pro/exchange-client/facade";
import type { Locale } from "@open-workspace/client-core/i18n";
import { exchangeEndpoints } from "@open-workspace/client-core/server";
import { univerLocale } from "./commands";
import { editorLocale } from "./locale";
import { resolveLicense } from "./license";
import { editorTheme } from "./theme";
import { registerForPhone, type PhonePlugins } from "./phone";

type LocalePack = { default: ILocales[string] };

/**
 * The shared half of Office import and export in plugin mode; each product adds its own exchange client after it.
 * The routes are the workspace server's, so nothing happens until an import or export is asked for.
 */
export function registerExchangeClient(univer: Univer, unit?: string) {
  const endpoints = exchangeEndpoints();
  // PDF resolves embedded pictures through Exchange. Sign each part in the context of its owning document.
  if (unit) endpoints.signUrlServerUrl += `?unitID=${encodeURIComponent(unit)}`;
  univer.registerPlugin(UniverExchangeClientPlugin, endpoints);
}

/**
 * Creates the Univer instance every Pro product (Base, Board, PDF) starts from, in plugin mode.
 * The order follows the Univer `all-unit` example: the license first, then the plugins the product
 * plugins depend on, so none of them is registered implicitly without its configuration.
 */
/**
 * `phone` swaps each plugin registered on it for its mobile part (phone.ts). A Univer that collaborates leaves undo,
 * permissions and mentions to the collaboration client (collaboration.ts).
 */
export async function createProUniver(locale: Locale, packs: Promise<LocalePack[]>, phone?: PhonePlugins, collaborates = false, unit?: string) {
  const type = univerLocale(locale);
  const [placed, loadedPacks, editorLicense] = await Promise.all([editorLocale(locale), packs, resolveLicense(collaborates)]);
  const univer = new Univer({
    ...editorTheme(),
    locale: type,
    ...placed,
    locales: { [type]: mergeLocales(...loadedPacks.map((pack) => pack.default)) },
    ...(collaborates ? { override: [[IUndoRedoService, null], [IAuthzIoService, null], [IMentionIOService, null]] } : {}),
  });
  if (phone) registerForPhone(univer, phone);
  univer.registerPlugin(UniverLicensePlugin, { license: editorLicense });
  univer.registerPlugin(UniverCollaborationPlugin);
  univer.registerPlugin(UniverRenderEnginePlugin);
  // A collaborated file keeps its pictures on the server: the collaboration client takes their storage over.
  univer.registerPlugin(UniverDrawingPlugin, { override: collaborates ? [[IImageIoService, null]] : [] });
  registerExchangeClient(univer, unit);
  return { univer, license: editorLicense, newAPI: () => FUniver.newAPI(univer) };
}
