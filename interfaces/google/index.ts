import { INTERFACE_CONTRACT, type InterfacePack } from "@open-workspace/client-core/interface";
import { EditorFrame } from "./frames/EditorFrame";
import { HomeFrame } from "./frames/HomeFrame";
import { ShellBarFrame } from "./frames/ShellBarFrame";
import { tokens } from "./tokens";

/**
 * The default interface pack: Google Workspace's look, as measured in docs/ui/. It brings the token set (`tokens/`,
 * built into `tokens.css`, which the application loads as a stylesheet before the first page) and Google's frames
 * (`frames/`): the products' bar, the editors' title bar over the menus and toolbar, and the editors' home page. The
 * editors' menus and toolbars are declared in Google's order by each editor, so the pack arranges none of them. A
 * second pack (U3) brings its own in their places; nothing here has to move for it.
 *
 * This module is part of the first script: it holds data and the three frames, which are layouts of a few elements
 * each and import nothing but their places' types.
 */
export const google: InterfacePack = {
  id: "google",
  name: "Google Workspace",
  version: "1.0.0",
  contract: INTERFACE_CONTRACT,
  reference: "docs/ui/",
  tokens,
  frames: { bar: ShellBarFrame, editor: EditorFrame, home: HomeFrame },
};
