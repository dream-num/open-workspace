import { INTERFACE_CONTRACT, type InterfacePack } from "@open-workspace/client-core/interface";
import { Ellipsis } from "@open-workspace/client-core/ui/icons";
import { CHAT_MESSAGE_PRESENTATION } from "@open-workspace/core/interface";
import { navigation } from "./arrange/navigation";
import { AppShell } from "./frames/AppShell";
import { EditorFrame } from "./frames/EditorFrame";
import { HomeFrame } from "./frames/HomeFrame";
import { PageSurface } from "./frames/PageSurface";
import { ShellBarFrame } from "./frames/ShellBarFrame";
import previewUrl from "./preview.svg?no-inline";
import { tokens } from "./tokens";

/**
 * Standalone Slack-style interface pack (U9, docs/ui/slack/, decision 0107):
 * - Zero dependency on `@open-workspace/interface-google` and zero bundled webfonts (0 KB font overhead)
 * - Persistent 40px top bar + 70px monochrome navigation rail + flush tinted sidebar + 6px-rounded content sheet
 * - Blue default palette plus Slate, Emerald, and Plum Light/Dark palettes
 * - Flat left-aligned own+other chat stream (`chat.message: "flat"`)
 */
export const slack: InterfacePack = {
  id: "slack",
  name: "Slack",
  version: "1.0.0",
  contract: INTERFACE_CONTRACT,
  reference: "docs/ui/slack/",
  tokens,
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
  capabilities: {
    fileFrameOwnsWorkspacePlaces: false,
    railIconStyle: "monochrome",
    persistentChrome: true,
    launcherStyle: "list",
    defaultStartPage: "chat",
    sidebarActionStyle: "header",
    pinnableRail: true,
  },
  presentation: {
    [CHAT_MESSAGE_PRESENTATION]: "flat",
  },
  defaultPalette: "blue",
  palettes: [
    { id: "blue", label: "Blue", swatch: "#1d3c5c", darkSwatch: "#0f2236" },
    { id: "slate", label: "Slate", swatch: "#eceef1", darkSwatch: "#121417" },
    { id: "emerald", label: "Emerald", swatch: "#113b2e", darkSwatch: "#0b241d" },
    { id: "plum", label: "Plum", swatch: "#3f0e40", darkSwatch: "#1c091d" },
  ],
  themeColor: { light: "#1d3c5c", dark: "#0f2236" },
  preview: previewUrl,
  frames: {
    appShell: AppShell,
    pageSurface: PageSurface,
    bar: ShellBarFrame,
    editor: EditorFrame,
    home: HomeFrame,
  },
  icons: {
    family: "Material Symbols",
    style: "outlined",
    weight: 400,
    opticalSizes: [20, 24, 48],
    resolve: (name) => (name === "Grip" ? Ellipsis : undefined),
  },
  arrange: { navigation },
};
