// Adapted from dream-num/univer-workspace a4e6419, features/editor/comparison-univer.ts
// (Apache-2.0). Reuse the Office presets, without opening a collaboration session.
import { CommandType, CustomCommandExecutionError, generateRandomId, ICommandService, mergeLocales, Univer, UniverInstanceType } from "@univerjs/core";
import { CollaborationController } from "@univerjs-pro/collaboration-client";
import type { IPreset, IPresetPlugin } from "@univerjs/presets";
import { EMPTY } from "rxjs";
import { packLanguage } from "../commands";
import { resolveLicense } from "../license";
import { editorLocale } from "../locale";
import { editorTheme } from "../theme";
import type { UnitComparisonUniverFactory } from "./viewer";

function register(univer: Univer, presets: readonly IPreset[], extra: readonly IPresetPlugin[]) {
  const plugins = new Map<string, IPresetPlugin>();
  for (const plugin of [...presets.flatMap(preset => preset.plugins), ...extra]) {
    const name = (Array.isArray(plugin) ? plugin[0] : plugin).pluginName;
    plugins.delete(name);
    plugins.set(name, plugin);
  }
  for (const plugin of plugins.values()) {
    if (Array.isArray(plugin)) univer.registerPlugin(plugin[0], plugin[1]);
    else univer.registerPlugin(plugin);
  }
}

export const createComparisonUniver: UnitComparisonUniverFactory = async ({ container, unitType, locale, darkMode }) => {
  container.id ||= "compare-" + generateRandomId(20);
  const language = packLanguage(locale);
  const setup = async () => {
    if (unitType === UniverInstanceType.UNIVER_BOARD) {
      const [{ createProUniver }, board] = await Promise.all([import("../pro"), import("../board")]);
      const { univer } = await createProUniver(locale, board.localePacks[language]());
      return { univer, install: () => board.registerBoardCanvas(univer, container, locale) };
    }
    const [placed, license] = await Promise.all([editorLocale(locale), resolveLicense(false)]);
    const options = { ...editorTheme(), darkMode, locale, ...placed };
    if (unitType === UniverInstanceType.UNIVER_SLIDE) {
      const slide = await import("../slide");
      const packs = await slide.localePacks[language]();
      const univer = new Univer({ ...options, locales: { [locale]: mergeLocales(...packs.map(p => p.default)) } });
      return { univer, install: () => slide.registerSlideCanvas(univer, container, license, false) };
    }
    if (unitType === UniverInstanceType.UNIVER_SHEET) {
      const sheet = await import("../sheet.plugins");
      const packs = await sheet.sheetLocales[language]();
      const univer = new Univer({ ...options, locales: { [locale]: mergeLocales(...packs.map(p => p.default)) } });
      return { univer, install: () => register(univer, sheet.sheetPresets(container, false, license, true), sheet.sheetPlugins) };
    }
    if (unitType !== UniverInstanceType.UNIVER_DOC) throw new Error("Unsupported comparison canvas");
    const doc = await import("../doc.plugins");
    const packs = await doc.docLocales[language]();
    const univer = new Univer({ ...options, locales: { [locale]: mergeLocales(...packs.map(p => p.default)) } });
    return { univer, install: () => register(univer, doc.docPresets(container, false, license), doc.docPlugins) };
  };
  const { univer, install } = await setup();
  try {
    // The collaboration Facade mixin is global even for a local snapshot.
    const injector = univer.__getInjector();
    injector.add([CollaborationController, { useValue: { entityInit$: EMPTY } as unknown as CollaborationController }]);
    install();
    injector.get(ICommandService).beforeCommandExecuted((command, options) => {
      if (command.type === CommandType.MUTATION && !options?.fromCollab && !options?.onlyLocal) {
        throw new CustomCommandExecutionError("This comparison is read-only.");
      }
    });
    return { univer, dispose: () => univer.dispose() };
  } catch (error) {
    univer.dispose();
    throw error;
  }
};
