import { INTERFACE_CONTRACT, type InterfacePack } from "@open-workspace/client-core/interface";

/**
 * The default interface pack: Google Workspace's look, as measured in docs/ui/. It brings the token set
 * (`tokens/`, built into `tokens.css`, which the application loads as a stylesheet before the first page) and names
 * no frames, skin or arrangement of its own: those of the platform are Google's today, the editors' menus and toolbars
 * are declared in Google's order by each editor, and the skin is the stylesheets beside the components. A second
 * pack (U3) brings its own in their places; nothing here has to move for it.
 *
 * This module is part of the first script: it stays a few lines of data.
 */
export const google: InterfacePack = {
  id: "google",
  name: "Google Workspace",
  version: "1.0.0",
  contract: INTERFACE_CONTRACT,
  reference: "docs/ui/",
  // The contexts of `tokens/theme.resolver.json`; interfaces/tools/tokens.mjs checks that they agree.
  tokens: {
    stylesheet: "tokens.css",
    contexts: { theme: ["light", "dark"], shape: ["default", "soft", "square"], font: ["default", "system", "serif"] },
  },
};
