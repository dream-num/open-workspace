import { INTERFACE_CONTRACT, type InterfacePack } from "@open-workspace/client-core/interface";
import { navigation } from "./arrange/navigation";
import { EditorFrame } from "./frames/EditorFrame";
import { HomeFrame } from "./frames/HomeFrame";
import { ShellBarFrame } from "./frames/ShellBarFrame";
import { tokens } from "./tokens";

/**
 * The default interface pack: Google Workspace's look, as measured in docs/ui/. It brings the token set (`tokens/`,
 * built into `tokens.css`, which the application loads as a stylesheet before the first page), Google's frames
 * (`frames/`): the products' bar, the editors' title bar over the menus and toolbar, and the editors' home page, the
 * skin the application loads with the tokens (`skin/`): the page, the shared components and the products' homes, and
 * the arrangement of the navigation (`arrange/navigation.ts`): the launcher's groups and the home page's drawer. The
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
  // Loaded by the application after the client core's base.css, in this order (apps/web/src/main.tsx).
  // Component-specific stylesheets in `parts` load lazily alongside each component's own chunk.
  skin: {
    stylesheets: ["skin/controls.css", "skin/shell.css", "skin/home.css"],
    parts: {
      editor: () => import("./skin/editor.css"),
      sharing: () => import("./skin/sharing.css"),
      people: () => import("./skin/people.css"),
      panels: () => import("./skin/panels.css"),
      embed: () => import("./skin/embed.css"),
      voice: () => import("./skin/voice.css"),
      knowledge: () => import("./skin/knowledge.css"),
    },
  },
  frames: { bar: ShellBarFrame, editor: EditorFrame, home: HomeFrame },
  icons: {
    family: "Material Symbols",
    style: "outlined",
    weight: 400,
    opticalSizes: [20, 24, 48],
  },
  arrange: { navigation },
};
