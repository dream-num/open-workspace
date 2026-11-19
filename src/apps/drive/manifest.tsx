import { lazy } from "react";
import type { AppManifest } from "../../platform/apps";
import { isContainer, isTrashed } from "../../platform/model";
import { File, HardDrive } from "../../platform/ui/icons";
import { Drive, drivePages } from "./Drive";

/** Drive's own mark: a folder in a blue-to-violet blend with a cloud on its front. Drawn for this application. */
function DriveMark({ size }: { size: number }) {
  return <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden>
    <defs>
      <linearGradient id="ow-drive-front" x1="6" y1="16" x2="42" y2="42" gradientUnits="userSpaceOnUse">
        <stop stopColor="#4ea1ff"/><stop offset="1" stopColor="#7a5cff"/>
      </linearGradient>
    </defs>
    <path d="M6 13a5 5 0 0 1 5-5h8.4a5 5 0 0 1 3.7 1.6l1.9 2.1a3.5 3.5 0 0 0 2.6 1.1H37a5 5 0 0 1 5 5V24H6z" fill="#2b5fe3"/>
    <rect x="4" y="16.5" width="40" height="24.5" rx="6.5" fill="url(#ow-drive-front)"/>
    <path d="M18.6 34.5a4.6 4.6 0 0 1-.5-9.17 6.6 6.6 0 0 1 12.6-1.1 5.2 5.2 0 0 1-.9 10.27z" fill="#fff" fillOpacity=".96"/>
  </svg>;
}

/**
 * Drive is the home app: the file manager most visits start on, so its page loads with the first one. It owns
 * the `upload` kind, a file kept as the bytes that were uploaded, and shows those in its viewer.
 */
export const drive: AppManifest = {
  id: "drive",
  name: "Drive",
  color: "#5f6368",
  icon: HardDrive,
  Mark: DriveMark,
  Page: Drive,
  home: true,
  title(route, files, t) {
    const [, page = "", id] = route.split("/");
    const here = page === "folder" || page === "project"
      ? files.find((file) => file.id === id && isContainer(file.kind) && !isTrashed(files, file)) : undefined;
    return here?.name ?? t(drivePages[page as keyof typeof drivePages] ?? "Home");
  },
  kinds: [{
    id: "upload", label: "File", plural: "Uploads", title: "Untitled file", color: "#6e617f", icon: File,
    View: lazy(() => import("./Preview")), creatable: false,
  }],
};
