import { lazy } from "react";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import type { ResourceLinkDeclaration } from "@open-workspace/core/resource-links";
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

const DRIVE_FOLDER_TYPE = ["drive", "folder"].join(".");

const driveResourceLinks: ResourceLinkDeclaration = {
  module: "drive",
  patterns: [
    "/d/:file",
    "#/file/:file",
    "#/open/:file",
    "#/drive/folder/:folder",
    "#/folder/:folder",
  ],
  types: [FILE_RESOURCE_TYPE, DRIVE_FOLDER_TYPE],
  patternTypes: {
    "/d/:file": FILE_RESOURCE_TYPE,
    "#/file/:file": FILE_RESOURCE_TYPE,
    "#/open/:file": FILE_RESOURCE_TYPE,
    "#/drive/folder/:folder": DRIVE_FOLDER_TYPE,
    "#/folder/:folder": DRIVE_FOLDER_TYPE,
  },
};

export const drive: AppManifest = {
  id: "drive",
  notificationFeed: { sources: [{ app: "drive" }, { app: "office" }, { app: "requests", category: "file_access" }], Actions: lazy(() => import("./DriveActions")) },
  name: "Drive",
  color: "#1a73e8",
  icon: HardDrive,
  Page: Drive,
  home: true,
  resourceLinks: [driveResourceLinks],
  startPage: true,
  // Where a file's address opens nothing for this person, Drive offers to ask whoever may share it (AGP-033).
  unavailableFile: lazy(() => import("./AskForAccess")),
  title(route, files, t) {
    if (route.split("?")[0] === "/search") return t("drive.searchResults");
    const parts = route.split("/");
    const page = parts[1] === "drive" && parts[2] === "folder" ? "folder" : (parts[1] ?? "");
    const id = parts[1] === "drive" && parts[2] === "folder" ? parts[3] : parts[2];
    const here = page === "folder" || page === "project"
      ? files.find((file) => file.id === id && isContainer(file.kind) && !isTrashed(files, file)) : undefined;
    return here?.name ?? t(drivePages[page as keyof typeof drivePages] ?? "drive.page.home");
  },
  kinds: [{
    id: "upload", label: "File", plural: "Uploads", title: "Untitled file", color: "#6e617f", icon: File,
    View: lazy(() => import("./Preview")), creatable: false,
  }],
};
