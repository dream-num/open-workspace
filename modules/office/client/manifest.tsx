import { FileText, FileType } from "@open-workspace/client-core/ui/icons";
import type { AppManifest, FileKind } from "@open-workspace/client-core/apps";
import { FileAppHome } from "@open-workspace/client-core/home";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { SmartDoc } from "./glyphs";
import { officeKinds, type OfficeKind } from "./kinds";
import { watchAgentToken } from "./agent-page";
import { officeResourceLinks, watchOfficeLinkRoutes } from "./link-target";
import { officeStarters } from "./templates";
import { Thumbnail } from "./Thumbnail";
import { artworkIcon } from "@open-workspace/client-core/ui/symbol";
import sprite from "./product-marks.svg?no-inline";

/*
 * The editors built on the Univer SDK. Each is an app of its own in the launcher, with one kind of file under
 * the same id. A file opens in the platform's editor shell, which loads the SDK and the product's module
 * (registry.ts) at that moment; the home pages are the platform's page for apps that make files.
 */

type Product = { name: string } & Pick<FileKind, "label" | "plural" | "title" | "color" | "icon" | "frame" | "margins" | "cover" | "converts" | "convertsOnUpload" | "mountCapabilities">;

const spreadsheets = ["xlsx", "xls", "csv", "tsv"];

// `name` is what the app is called, as in "Docs home"; `label` and `plural` name its files.
const products: Record<OfficeKind, Product> = {
  doc: {
    name: "Docs", label: "Document", plural: "Documents", title: "Untitled document", color: "#5c99ff", icon: FileText,
    cover: { unit: "doc" }, converts: ["docx", "doc"], convertsOnUpload: ["docx", "doc"],
  },
  // Smart Docs are documents without pages: one flowing page of blocks, the SDK's modern document format.
  smartdoc: {
    name: "Smart Docs", label: "Smart doc", plural: "Smart docs", title: "Untitled smart doc", color: "#02b6ca", icon: SmartDoc,
    cover: { unit: "doc" }, converts: ["docx", "doc"],
  },
  sheet: {
    name: "Sheets", label: "Spreadsheet", plural: "Spreadsheets", title: "Untitled spreadsheet", color: "#33ba70", icon: artworkIcon(sprite, "app-sheets"),
    frame: "sheet", margins: true, cover: { unit: "sheet" }, converts: spreadsheets, convertsOnUpload: ["xlsx", "xls"],
  },
  slide: {
    name: "Slides", label: "Presentation", plural: "Presentations", title: "Untitled presentation", color: "#f0b211", icon: artworkIcon(sprite, "app-slides"),
    frame: "slide", cover: { unit: "slide", whole: true }, converts: ["pptx", "ppt"], convertsOnUpload: ["pptx", "ppt"],
  },
  // The SDK calls these Bases and Boards; the names people see say what they are.
  base: {
    name: "Smart Tables", label: "Smart table", plural: "Smart tables", title: "Untitled smart table", color: "#b37af6", icon: artworkIcon(sprite, "app-tables"),
    frame: "sheet", margins: true, cover: { unit: "base" }, converts: spreadsheets,
  },
  // A board's background carries on around its cover; a slide sits on paper, with the frame's white above and below.
  board: {
    name: "Whiteboard", label: "Whiteboard", plural: "Whiteboards", title: "Untitled whiteboard", color: "#fd8b3f", icon: artworkIcon(sprite, "app-whiteboard"),
    frame: "sheet", cover: { unit: "board", whole: true, ownBackground: true },
  },
  pdf: { name: "PDF", label: "PDF", plural: "PDFs", title: "Untitled PDF", color: "#f56858", icon: FileType, cover: { unit: "doc" }, converts: ["pdf"], mountCapabilities: ["canEdit", "canPrint"] },
};

// A browser agent's page carries the app's token in its address: it is taken out before the page draws, and before the
// shell reads an address the page moves to (AGP-053). Office deep-link aliases (#/sheets/:id, #/slides/:id, #/docs/:id)
// normalize to #/file/:id while preserving ?range=, ?slide=, and ?heading= targets (LK1; CHAT-129).
if (typeof window !== "undefined") {
  watchAgentToken(window);
  watchOfficeLinkRoutes(window);
}

// The editors share one set of messages under `office.*`: the names of the apps, their files and templates, and
// what the editors say. The menus' translations are a set of their own, which the editors load when one opens.
registerMessages("office", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

export const office: AppManifest[] = officeKinds.map((id) => {
  const { name, ...kind } = products[id];
  return {
    id, name, messages: "office", service: "office", color: kind.color, icon: kind.icon, Page: FileAppHome,
    resourceLinks: [officeResourceLinks],
    kinds: [{
      // The registry imports the SDK: it loads when a file opens, not with the manifest.
      ...kind, id, editor: async () => (await import("./registry")).load(id), Miniature: Thumbnail,
      revisions: id === "pdf" ? undefined : async () => (await import("./file-revisions")).fileRevisions(id),
      templates: officeStarters.filter((template) => template.kind === id),
    }],
  };
});
