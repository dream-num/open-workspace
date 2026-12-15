import type { ResourceRef } from "./resource.ts";

/*
 * Who may do what to a file (W5; docs/design/permissions.md). A role says who someone is on a file, a setting how
 * much a role may do there, a policy how far a setting may go; the answer is where all three allow (AUTH-06). The
 * interface shows roles; every check is on an action (AUTH-02).
 */

/** In order: each may do what the ones before it may. The owner is a manager who cannot be removed. */
export const roles = ["viewer", "commenter", "editor", "manager"] as const;
export type Role = (typeof roles)[number];
export const rank = (role: Role | undefined) => role === undefined ? -1 : roles.indexOf(role);
export const atLeast = (role: Role | undefined, needed: Role) => rank(role) >= rank(needed);
export const higher = (left: Role | undefined, right: Role | undefined): Role | undefined => rank(left) >= rank(right) ? left : right;

export const actions = [
  "read", "comment", "edit", "create_child", "move", "trash", "restore", "delete", "list_access", "share", "manage_access",
  "copy", "duplicate", "print", "download", "export", "read_history", "restore_version",
  // Make a protected part inside a document: a range, a sheet, a section, a slide (decision 0095). Who may then change
  // a part is that part's own line, kept by the parts of a resource (parts.ts).
  "protect",
] as const;
export type Action = (typeof actions)[number];

/**
 * The P0 settings of a file or folder: the lowest role that may do what each governs. On a folder a setting is a
 * ceiling for everything inside it.
 */
export const outputSettings = ["download", "export", "print", "duplicate"] as const;
export const accessSettings = {
  "collaborators.view": { governs: ["list_access"], choices: ["viewer", "editor", "manager"], default: "viewer" },
  "collaborators.invite": { governs: ["share"], choices: ["viewer", "editor", "manager"], default: "editor" },
  copy: { governs: ["copy"], choices: ["viewer", "editor", "manager"], default: "viewer" },
  // Existing take_out settings remain a floor on all four operations, including inherited restrictions.
  take_out: { governs: [], choices: ["viewer", "editor", "manager"], default: "viewer" },
  download: { governs: ["download"], choices: ["viewer", "editor", "manager"], default: "viewer" },
  export: { governs: ["export"], choices: ["viewer", "editor", "manager"], default: "viewer" },
  print: { governs: ["print"], choices: ["viewer", "editor", "manager"], default: "viewer" },
  duplicate: { governs: ["duplicate"], choices: ["viewer", "editor", "manager"], default: "viewer" },
  comment: { governs: ["comment"], choices: ["viewer", "commenter", "editor"], default: "commenter" },
} as const satisfies Record<string, { governs: readonly Action[]; choices: readonly Role[]; default: Role }>;
export type AccessSetting = keyof typeof accessSettings;
export const accessSettingKeys = Object.keys(accessSettings) as AccessSetting[];

/** The role each action needs, where no setting draws the line. */
export const fixedRole: Partial<Record<Action, Role>> = {
  read: "viewer", edit: "editor", create_child: "editor", read_history: "editor", restore_version: "editor",
  manage_access: "manager", move: "manager", trash: "manager", restore: "manager", delete: "manager",
  protect: "editor",
};
/** The setting that draws an action's line. */
export const settingOf = (action: Action): AccessSetting | undefined =>
  accessSettingKeys.find((key) => (accessSettings[key].governs as readonly Action[]).includes(action));

/**
 * Who a grant names: a person, a group of the organization, or everyone who is a member of it; or a set of people a
 * module keeps, named `<module>.<type>`, such as the members of a Chat conversation, whom a grant reaches while they
 * belong to it (decision 0026).
 */
export type Subject = { kind: "user"; id: string } | { kind: "group"; id: string } | { kind: "members" } | { kind: ModuleSubjectKind; id: string };
/** The kind of a subject a module provides: `<module>.<type>`. */
export type ModuleSubjectKind = `${string}.${string}`;
/** A primary department and its descendants, independent of any chat room. */
export const DEPARTMENT_SUBJECT = "organization.department" as const;
/** Organization functional role subject kind (`organization.role:<id>`, BP57 Step B, decision 0076). */
export const ORGANIZATION_ROLE_SUBJECT = "organization.role" as const;
export const isModuleSubject = (subject: Subject): subject is { kind: ModuleSubjectKind; id: string } => subject.kind.includes(".");

export interface Grant {
  resource: ResourceRef;
  subject: Subject;
  role: Role;
  grantedBy: string;
  grantedAt: number;
}

/** What a client may offer for one file, worked out on the server (AUTH-11). A client never works out a role itself. */
export interface FileCapabilities {
  canRead: boolean; canComment: boolean; canEdit: boolean; canCreateChild: boolean;
  canMove: boolean; canTrash: boolean; canDelete: boolean;
  canSeeAccess: boolean; canShare: boolean; canManageAccess: boolean;
  canCopy: boolean; canDuplicate: boolean; canPrint: boolean; canDownload: boolean; canExport: boolean;
  canReadHistory: boolean;
  /**
   * Whether the caller may make a protected part inside the document (decision 0095). Optional so that capabilities
   * written before it still type; the authorization service always answers it.
   */
  canProtect?: boolean;
}
export const capabilityOf: Record<keyof FileCapabilities, Action> = {
  canRead: "read", canComment: "comment", canEdit: "edit", canCreateChild: "create_child", canMove: "move", canTrash: "trash", canDelete: "delete",
  canSeeAccess: "list_access", canShare: "share", canManageAccess: "manage_access", canCopy: "copy", canDuplicate: "duplicate",
  canPrint: "print", canDownload: "download", canExport: "export", canReadHistory: "read_history", canProtect: "protect",
};

/** Where an answer about access comes from (AUTH-04). */
export interface AccessExplanation {
  role: Role | null;
  owner: boolean;
  sources: { via: "owner" | "direct" | "group" | "role" | "members" | "folder" | "drive"; on: string; role: Role; subject?: Subject }[];
  actions: Record<Action, { allowed: boolean; limitedBy?: AccessLimit }>;
  /**
   * The protected places above the resource, nearest first, and whether its content reaches this caller from where they
   * ask (EN2, decision 0044): protection adds where from to what the role allows. Absent when nothing protects it.
   */
  protection?: { places: { type: string; id: string }[]; allowed: boolean; reason?: string };
}

/** What drew the line of one answer, for an explanation and a refusal. */
export interface AccessLimit {
  /** `part`: a protected part's own line, inside a resource the caller may otherwise change (decision 0095). */
  kind: "role" | "setting" | "policy" | "drive" | "agent" | "part"; setting?: AccessSetting; where?: string; needs?: Role;
  /** For `agent`: the rule of the person's agent that drew the line, and the level that set it (decision 0042). */
  rule?: string; level?: string;
}

/** A setting as it is in effect on one file: its own value, and what limits it. */
export interface SettingInEffect {
  key: AccessSetting;
  value: Role;
  /** Where the value in effect comes from. */
  from: "default" | "document" | "folder" | "drive" | "policy";
  /** The folder or Drive whose ceiling applies. */
  where?: string;
  /** The file's own value, when it has one. */
  own?: Role;
  /** When the file's own value was put there by one of the organization's administrators, from Admin (W13). */
  byAdministrator?: { id: string; at: number };
  /** A lock an administrator put on the setting: the file's managers cannot change it until it is lifted (W13). */
  locked?: { reason: string; by: string; at: number };
  version: number;
  choices: { value: Role; available: boolean; excludedBy?: "folder" | "drive" | "policy" | "take_out" }[];
}

/** One app-specific role mapped onto the four core workspace roles (`viewer`, `commenter`, `editor`, `manager`) (BP57 Step D, A.3.4). */
export interface ResourceRoleEntry {
  /** App-specific role name, e.g. `owner`, `manager`, `member`, `host`, `participant`, `free_busy`, `details`, `edit`, `manage`. */
  role: string;
  /** The core workspace role (`viewer`, `commenter`, `editor`, `manager`) this app role maps onto. */
  coreRole: Role;
  /** Optional explanation of what this app role grants or restricts. */
  description?: string;
}

/**
 * Mandatory declaration of how a module's resource kind and its app-specific roles map onto the four core roles
 * (`viewer`, `commenter`, `editor`, `manager`). Checked by `scripts/capabilities.mjs` in `pnpm check` (BP57 Step D, A.3.4).
 */
export interface ResourceRoleMapping {
  /** Grant resource kind declared in `platform/core/src/grant.ts`, such as `chat.conversation`, `meet.meeting`, `calendar.calendar`, `drive.file`. */
  resourceKind: string;
  /** Human-readable display label for Access Review and documentation. */
  label?: string;
  /** App-specific roles mapped onto the four core roles. */
  roles: readonly ResourceRoleEntry[];
  /** Optional note on app-specific constraints (for example, smart-table record/field permissions restrict editing only, or Sites publication audience). */
  notes?: string;
}
