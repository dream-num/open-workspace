import { lazy, useId } from "react";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import type { ResourceLinkDeclaration } from "@open-workspace/core/resource-links";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { isContainer, isTrashed } from "@open-workspace/client-core/model";
import { File, HardDrive } from "@open-workspace/client-core/ui/icons";
import { drivePages } from "./pages";

registerMessages("drive", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Drive's own mark: an open folder in the blues of this workspace, its front leaning forward with a cloud on
 * it. Drawn for this application.
 */
function DriveMark({ size }: { size: number }) {
  // Each drawing names its own blends: one in a drawing that is not shown paints nothing for the others.
  const id = useId();
  return <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden>
    <defs>
      <linearGradient id={`${id}-back`} x1="8" y1="8" x2="40" y2="30" gradientUnits="userSpaceOnUse">
        <stop stopColor="#0b57d0"/><stop offset="1" stopColor="#0842a0"/>
      </linearGradient>
      <linearGradient id={`${id}-front`} x1="8" y1="18" x2="40" y2="42" gradientUnits="userSpaceOnUse">
        <stop stopColor="#3db4ff"/><stop offset="1" stopColor="#0b6fe0"/>
      </linearGradient>
    </defs>
    <path fill={`url(#${id}-back)`} d="M5 12.5A4.5 4.5 0 0 1 9.5 8h9.1c1.3 0 2.5.5 3.4 1.5l2.2 2.4c.5.5 1.1.8 1.8.8h12.5a4.5 4.5 0 0 1 4.5 4.5V34H5z"/>
    <path fill={`url(#${id}-front)`} d="M3.6 21.7A4.2 4.2 0 0 1 7.8 17h32.4a4.2 4.2 0 0 1 4.2 4.7l-1.7 15a4.8 4.8 0 0 1-4.8 4.3H10.1a4.8 4.8 0 0 1-4.8-4.3z"/>
    <path fill="#fff" d="M19.3 34.2a4 4 0 0 1-.4-7.98 5.7 5.7 0 0 1 10.9-.95 4.5 4.5 0 0 1-.8 8.93z"/>
  </svg>;
}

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
  name: "Drive",
  color: "#5f6368",
  icon: HardDrive,
  Mark: DriveMark,
  Page: Drive,
  home: true,
  resourceLinks: [driveResourceLinks],
  startPage: true,
  // Where a file's address opens nothing for this person, Drive offers to ask whoever may share it (AGP-033).
  unavailableFile: lazy(() => import("./AskForAccess")),
  title(route, files, t) {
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
