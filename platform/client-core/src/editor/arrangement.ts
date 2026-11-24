import { currentPack } from "../interface";
import { arrange, arrangementOf, commandCatalog, type CommandCatalog } from "../ui/arrange";
import type { MenuGroup } from "../ui/menu";
import type { ToolEntry } from "../ui/Toolbar";

/** What has been reported, so that an editor that grows and is arranged again does not say the same thing twice. */
const reported = new Set<string>();

/**
 * Where an open editor's commands sit. Without a pack's arrangement for the kind, the menus and the toolbar stay
 * exactly as the editor declared them, which for the default pack is Google's. With one, the commands are placed as
 * it says and what it names that the editor does not have is left out, with a warning in the console. `searchable`
 * holds every command as the editor declared it, for the search of the menus, so that a command the pack does not
 * place stays reachable.
 */
export function arrangeEditor<C>(kind: string, menus: MenuGroup<C>[], toolbar: ToolEntry<C>[], actions: ToolEntry<C>[]) {
  const pack = currentPack();
  const choose = pack?.arrange?.editor;
  if (!pack || !choose) return { menus, searchable: menus, toolbar, actions };
  const catalog = commandCatalog(menus, toolbar, actions);
  const chosen = choose(kind, catalog as unknown as CommandCatalog<unknown>, arrangementOf(menus, toolbar, actions));
  if (!chosen) return { menus, searchable: menus, toolbar, actions };
  const placed = arrange(chosen, catalog);
  for (const problem of placed.problems) {
    const key = `${pack.id}:${kind}:${problem}`;
    if (reported.has(key)) continue;
    reported.add(key);
    console.warn(`The interface pack "${pack.id}" arranges the ${kind} editor: ${problem}.`);
  }
  return { menus: placed.menus, searchable: menus, toolbar: placed.toolbar, actions: placed.actions };
}
