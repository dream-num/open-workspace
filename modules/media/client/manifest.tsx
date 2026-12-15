import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { FileAppHome } from "@open-workspace/client-core/home";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { FileImage } from "@open-workspace/client-core/ui/icons";
import { ImageMiniature } from "./ImageMiniature";

registerMessages("images", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Images: the image editor of the media module. An image file is made from an uploaded picture, which stays as it
 * is: Drive's "Edit" on a picture adds the image file next to it (docs/guides/extending.md). The video editor is not
 * built ([decision 0096](../../../docs/decisions/0092-image-editor-in-phase-1.md)).
 */
export const media: AppManifest = {
  id: "media",
  // Meet names its call permissions "media.…" in the page, so the texts live under a namespace of their own.
  messages: "images",
  name: "Images",
  color: "#d93025",
  icon: FileImage,
  // Pictures open from Drive. Keep the file editor and existing links without a separate app tile.
  offered: async () => false,
  Page: FileAppHome,
  kinds: [{
    // Written into every image file; the contract names it IMAGE_KIND. Spelled out here so the first script stays small.
    id: "image",
    label: "Image", plural: "Images", title: "Untitled image",
    color: "#d93025", icon: FileImage,
    frame: "sheet",
    Miniature: ImageMiniature,
    // An image file starts from a picture, never from nothing.
    creatable: false,
    // The same list as IMPORTS in ./editor, which loads only when a file opens, and TIFF and HEIC, which the server converts or refuses.
    converts: ["png", "jpg", "jpeg", "webp", "bmp", "avif", "svg", "tif", "tiff", "heic", "heif"],
    fromUpload: async (upload, name) => (await import("./make")).fromUpload(upload, name),
    PictureEditor: lazy(() => import("./PictureEditor")),
    picture: async (file) => (await import("./picture")).picture(file),
    editor: async () => (await import("./editor")).editor,
  }],
};
