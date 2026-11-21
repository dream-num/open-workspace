import type { Plugin, PluginCtor, Univer } from "@univerjs/core";
import type { IPreset, IPresetPlugin } from "@univerjs/presets";
import type { FormFactor } from "@open-workspace/client-core/form-factor";

/*
 * The editors on a phone. Univer gives every product and most features a mobile interface: a plugin registered in
 * place of the desktop one, under the same name (`UniverSheetsMobileUIPlugin` for `UniverSheetsUIPlugin`), and the
 * mobile workbench in place of the desktop one. An editor registers its desktop plugins as it always does; on a
 * phone they are swapped here for their mobile parts, a plugin without an interface stays as it is, and a desktop
 * interface without a mobile part is left out. The lists of mobile plugins are per product (phone.<product>.ts) and
 * load only on a phone.
 */

type Constructor = PluginCtor<Plugin>;
export type PhonePlugins = Map<string, Constructor>;

/** The mobile plugins of a product, by the name of the desktop plugin each takes the place of. */
export function phonePlugins(mobile: Constructor[], ui: { desktop: Constructor; mobile: Constructor }): PhonePlugins {
  const byName = new Map(mobile.map((plugin) => [plugin.pluginName, plugin]));
  // The workbench is the one mobile plugin with a name of its own.
  byName.set(ui.desktop.pluginName, ui.mobile);
  return byName;
}

/**
 * The plugin to register on a phone: its mobile part; the plugin itself when it has no interface; nothing when it is
 * a desktop interface with no mobile part, which would ask for desktop services the mobile workbench does not have.
 * What is left out is not offered on a phone, as Google's phone editors offer less than their desktop ones.
 */
function swap(phone: PhonePlugins, plugin: Constructor): Constructor | undefined {
  const mobile = phone.get(plugin.pluginName);
  if (mobile) return mobile;
  if (/UI_PLUGIN|UIPlugin|_UI$/.test(plugin.pluginName)) {
    console.debug(`Not on phones: ${plugin.pluginName}`);
    return undefined;
  }
  return plugin;
}

function swapEntry(phone: PhonePlugins, entry: IPresetPlugin): IPresetPlugin | undefined {
  const [plugin, config] = Array.isArray(entry) ? entry : [entry, undefined];
  const chosen = swap(phone, plugin);
  if (!chosen) return undefined;
  return Array.isArray(entry) ? [chosen, config] as IPresetPlugin : chosen;
}

/** Presets with each plugin swapped for its mobile part, the way Univer's own examples switch a preset to mobile. */
export const pluginsForPhone = (phone: PhonePlugins, plugins: IPresetPlugin[]): IPresetPlugin[] =>
  plugins.map((entry) => swapEntry(phone, entry)).filter((entry): entry is IPresetPlugin => entry !== undefined);

export const presetsForPhone = (phone: PhonePlugins, presets: IPreset[]): IPreset[] =>
  presets.map((preset) => ({ ...preset, plugins: pluginsForPhone(phone, preset.plugins) }));

/** A Univer that registers the mobile part of each plugin it is given, for the editors that register plugins one by one. */
export function registerForPhone(univer: Univer, phone: PhonePlugins) {
  const register = univer.registerPlugin.bind(univer) as (plugin: Constructor, config?: unknown) => void;
  (univer as unknown as { registerPlugin: typeof register }).registerPlugin = (plugin, config) => {
    const chosen = swap(phone, plugin);
    if (chosen) register(chosen, config);
  };
}

/** The mobile plugins of a product, on a phone; nothing on a desktop, where nothing is swapped. */
export async function phoneFor(form: FormFactor | undefined, load: () => Promise<{ default: PhonePlugins }>) {
  return form === "mobile" ? (await load()).default : undefined;
}
