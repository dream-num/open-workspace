/** The Admin shortcut requests the same dialog as Drive's New menu. */
export const newSharedDriveRoute = "/shared-drives?new=1";

/** The pages of Drive that list files. `folder` and `project` show what one container holds. */
export const drivePages = {
  activity: "drive.page.activity", "": "drive.page.home", files: "drive.page.files", "shared-drives": "drive.page.projects", shared: "drive.page.shared", recent: "drive.page.recent", starred: "drive.page.starred",
  trash: "drive.page.trash", storage: "drive.page.storage",
} as const;
