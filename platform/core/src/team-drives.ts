import type { CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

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
  /**
   * Set for a service account of the organization (decision 0056), which a shared drive takes as an internal member
   * with a role, whether or not the drive allows organization guests. Absent for a person.
   */
  kind?: "service";
}

export interface TeamDriveServiceAccount {
  id: string;
  name: string;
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
  memberCount?: number;
}

export interface TeamDrivePatch {
  id: string;
  name?: string;
  settings?: Partial<TeamDriveSettings>;
  expectedVersion?: number;
}

export interface TeamDriveMemberChange {
  id: string;
  userId: string;
  role: TeamDriveRole;
}

const idSchema = { type: "string", minLength: 1 };
const nameSchema = { type: "string", minLength: 1, pattern: "\\S" };
const roleSchema = { enum: [...teamDriveRoles] };
const versionSchema = { type: "integer", minimum: 0 };
const settingProperties = Object.fromEntries(teamDriveSettingKeys.map((key) => [key, { type: "boolean" }]));
const shape = (properties: Record<string, JsonSchema>, required: string[]) =>
  ({ type: "object", properties, required, additionalProperties: false } as const);
const settingLock = shape({ reason: nameSchema, by: idSchema, at: { type: "number" } }, ["reason", "by", "at"]);
export const teamDriveSchema = shape({
  id: idSchema,
  name: { type: "string" },
  settings: shape(settingProperties, [...teamDriveSettingKeys]),
  settingsVersion: versionSchema,
  locks: shape(Object.fromEntries(teamDriveSettingKeys.map((key) => [key, settingLock])), []),
  role: roleSchema,
  memberCount: { type: "integer", minimum: 0 },
  members: { type: "array", items: shape({ userId: idSchema, role: roleSchema, name: { type: "string" }, kind: { const: "service" } }, ["userId", "role"]) },
}, ["id", "name", "settings", "settingsVersion", "locks"]);

const byId = shape({ id: idSchema }, ["id"]);
const member = shape({ id: idSchema, userId: idSchema, role: roleSchema }, ["id", "userId", "role"]);
const driveUpdate = shape({
  id: idSchema, name: nameSchema, settings: { ...shape(settingProperties, []), minProperties: 1 }, expectedVersion: versionSchema,
}, ["id"]);

/** The HTTP capability route takes the same operation ids and arguments as MCP and the CLI. */
export const teamDriveOperations = {
  create: {
    id: "drive.drive.create", acts: [{ act: "create", resource: "drive.drive", undo: "drive.drive.delete" }],
    input: shape({ name: nameSchema }, ["name"]), output: teamDriveSchema,
  },
  list: {
    id: "drive.drive.list", acts: [{ act: "reach", resource: "drive.drive" }],
    input: shape({ includeMemberCounts: { type: "boolean" } }, []), output: { type: "array", items: teamDriveSchema },
  },
  get: {
    id: "drive.drive.get", acts: [{ act: "read", resource: "drive.drive" }],
    input: byId, output: teamDriveSchema,
  },
  update: {
    id: "drive.drive.update", acts: [{ act: "manage_access", resource: "drive.drive", reaches: ["people"] }],
    input: driveUpdate, output: teamDriveSchema,
  },
  delete: {
    id: "drive.drive.delete", acts: [{ act: "trash", resource: "drive.drive", undo: "drive.file.restore" }],
    input: byId, output: byId,
  },
  addMember: {
    id: "drive.drive.member.add", acts: [{ act: "add_member", resource: "drive.drive", reaches: ["people"] }],
    input: member, output: teamDriveSchema,
  },
  updateMember: {
    id: "drive.drive.member.update", acts: [{ act: "change_role", resource: "drive.drive", reaches: ["people"] }],
    input: member, output: teamDriveSchema,
  },
  removeMember: {
    id: "drive.drive.member.remove", acts: [{ act: "remove_member", resource: "drive.drive" }],
    input: shape({ id: idSchema, userId: idSchema }, ["id", "userId"]), output: byId,
  },
  serviceAccounts: {
    id: "drive.drive.serviceaccount.list", acts: [{ act: "read", resource: "drive.drive" }],
    input: byId,
    output: shape({ accounts: { type: "array", items: shape({ id: idSchema, name: { type: "string" } }, ["id", "name"]) } }, ["accounts"]),
  },
} as const satisfies Record<string, Pick<CapabilityDefinition, "acts" | "id" | "input" | "output">>;

const event = (type: string, description: string, data: EventDefinition["data"]) =>
  ({ type, description, data, version: 1, resource: "drive.file" });

/** The event subject is the existing project root, whose id and authorization apply to the Drive. */
export const teamDriveEvents = {
  created: event("drive.drive.created", "An organization created a shared drive.", byId),
  changed: event("drive.drive.changed", "The settings, name, membership role, or trash state of a shared drive changed.",
    shape({ id: idSchema, fields: { type: "array", items: { enum: ["name", "settings", "members", "trashedAt"] }, minItems: 1, uniqueItems: true } }, ["id", "fields"])),
  memberAdded: event("drive.drive.member.added", "A person or a service account joined a shared drive, with the role they were given in it. kind is service for a service account.",
    shape({ id: idSchema, userId: idSchema, role: roleSchema, kind: { const: "service" } }, ["id", "userId", "role"])),
  memberRemoved: event("drive.drive.member.removed", "A person's or a service account's membership of a shared drive ended.",
    shape({ id: idSchema, userId: idSchema }, ["id", "userId"])),
} as const satisfies Record<string, EventDefinition>;
