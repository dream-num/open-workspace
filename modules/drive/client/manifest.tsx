import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { isContainer, isTrashed } from "@open-workspace/client-core/model";
import { File, HardDrive } from "@open-workspace/client-core/ui/icons";
import { drivePages } from "./pages";

registerMessages("drive", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Drive is the home app: the file manager most visits start on. Its page loads on demand like every other app's, so
 * the first script carries only the manifests; it is fetched as soon as the first route asks for it. It owns the
 * `upload` kind, a file kept as the bytes that were uploaded, and shows those in its viewer.
 */
const Drive = lazy(() => import("./Drive").then((module) => ({ default: module.Drive })));

export const drive: AppManifest = {
  id: "drive",
  name: "Drive",
  color: "#1a73e8",
  icon: HardDrive,
  Page: Drive,
  home: true,
  // Where a file's address opens nothing for this person, Drive offers to ask whoever may share it (AGP-033).
  unavailableFile: lazy(() => import("./AskForAccess")),
  title(route, files, t) {
    const [, page = "", id] = route.split("/");
    const here = page === "folder" || page === "project"
      ? files.find((file) => file.id === id && isContainer(file.kind) && !isTrashed(files, file)) : undefined;
    return here?.name ?? t(drivePages[page as keyof typeof drivePages] ?? "drive.page.home");
  },
  kinds: [{
    id: "upload", label: "File", plural: "Uploads", title: "Untitled file", color: "#6e617f", icon: File,
    View: lazy(() => import("./Preview")), creatable: false,
  }],
};
