/** Team Drives keep the ids, paths and catalog kind of the projects they replace. */
export const teamDriveRoles = ["viewer", "commenter", "contributor", "contentManager", "manager"] as const;
export type TeamDriveRole = typeof teamDriveRoles[number];

export const teamDriveSettingKeys = ["allowGuests", "allowNonMembers", "allowViewerCopies", "creatorsManage"] as const;
export type TeamDriveSetting = typeof teamDriveSettingKeys[number];
export type TeamDriveSettings = Record<TeamDriveSetting, boolean>;

export const defaultTeamDriveSettings: Readonly<TeamDriveSettings> = {
  allowGuests: false,
  allowNonMembers: true,
  allowViewerCopies: true,
  creatorsManage: true,
};

export interface TeamDriveMember {
  userId: string;
  role: TeamDriveRole;
  name?: string;
}

export interface TeamDrive {
  id: string;
  name: string;
  settings: TeamDriveSettings;
  settingsVersion: number;
  locks: Partial<Record<TeamDriveSetting, { reason: string; by: string; at: number }>>;
  /** The caller's Drive role, independent of their role on any individual file. */
  role?: TeamDriveRole;
  members?: TeamDriveMember[];
}
