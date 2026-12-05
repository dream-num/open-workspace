import type { EventDefinition } from "./event.ts";

/*
 * Business Plus organization tenancy (1–300 seats) and employee directory administration contracts (BP38; ORG-BP-001, ORG-BP-002).
 * Pure types, constants, validation helpers and event schemas shared between server and client packages.
 */

export const MIN_SEAT_LIMIT = 1;
export const MAX_SEAT_LIMIT = 300;
export const DEFAULT_SEAT_LIMIT = 300;
export const DEFAULT_SEAT_WARNING_PERCENT = 80;
export const MIN_SEAT_WARNING_PERCENT = 50;
export const MAX_SEAT_WARNING_PERCENT = 99;

export const seatEnforcements = ["hard", "soft"] as const;
export type SeatEnforcement = (typeof seatEnforcements)[number];

export const seatStatuses = ["ok", "warning", "at_limit", "over_limit"] as const;
export type SeatStatus = (typeof seatStatuses)[number];

export const seatSettingKeys = {
  limit: "organization.seatLimit",
  enforcement: "organization.seatEnforcement",
  warningPercent: "organization.seatWarningPercent",
} as const;

export interface SeatDepartmentSummary {
  departmentId: string | null;
  name: string;
  activeSeats: number;
}

export interface SeatOverview {
  workspace: string;
  plan: "business_plus";
  minSeats: number;
  maxSeats: number;
  limit: number;
  enforcement: SeatEnforcement;
  warningPercent: number;
  activeSeats: number;
  availableSeats: number;
  overLimitBy: number;
  utilizationPercent: number;
  status: SeatStatus;
  suspendedMembers: number;
  guests: number;
  pendingInvitations: number;
  pendingSeatInvitations: number;
  roles: {
    owners: number;
    admins: number;
    members: number;
    guests: number;
  };
  byDepartment: SeatDepartmentSummary[];
}

export function seatStatusOf(activeSeats: number, limit: number, warningPercent: number): SeatStatus {
  if (activeSeats > limit) return "over_limit";
  if (activeSeats === limit) return "at_limit";
  const percent = limit > 0 ? Math.round((activeSeats / limit) * 100) : 100;
  if (percent >= warningPercent) return "warning";
  return "ok";
}

export const directorySharingModes = ["enabled", "disabled"] as const;
export type DirectorySharingMode = (typeof directorySharingModes)[number];

export const externalDirectorySharingModes = ["none", "organization_users", "all_contacts"] as const;
export type ExternalDirectorySharingMode = (typeof externalDirectorySharingModes)[number];

export const directoryProfileFields = [
  "title",
  "department",
  "manager",
  "phone",
  "location",
  "employeeId",
  "costCenter",
  "customAttributes",
] as const;
export type DirectoryProfileField = (typeof directoryProfileFields)[number];

export const DEFAULT_DIRECTORY_VISIBLE_FIELDS: readonly DirectoryProfileField[] = [
  "title",
  "department",
  "manager",
  "phone",
  "location",
  "customAttributes",
];

export const directorySelfEditableFields = ["reading", "title", "phone", "location"] as const;
export type DirectorySelfEditableField = (typeof directorySelfEditableFields)[number];

export const DEFAULT_DIRECTORY_EDITABLE_FIELDS: readonly DirectorySelfEditableField[] = [
  "reading",
  "phone",
  "location",
];

export const directoryAttributeTypes = ["text", "number", "boolean", "date"] as const;
export type DirectoryAttributeType = (typeof directoryAttributeTypes)[number];

export const directoryAttributeVisibilities = ["organization", "admins_only"] as const;
export type DirectoryAttributeVisibility = (typeof directoryAttributeVisibilities)[number];

export const DIRECTORY_ATTRIBUTE_KEY = /^[a-z][a-z0-9_]{1,47}$/;
export const MAX_DIRECTORY_ATTRIBUTES = 50;
export const MAX_DIRECTORY_ATTRIBUTE_VALUE_LENGTH = 200;

export const directorySettingKeys = {
  sharing: "organization.directorySharing",
  externalSharing: "organization.directoryExternalSharing",
  visibleFields: "organization.directoryVisibleFields",
  editableFields: "organization.directoryEditableFields",
} as const;

export interface DirectoryAttributeDefinition {
  id: string;
  workspaceId: string;
  key: string;
  label: string;
  valueType: DirectoryAttributeType;
  visibility: DirectoryAttributeVisibility;
  selfEditable: boolean;
  createdAt: number;
  updatedAt: number;
}

export type DirectoryAttributeValue = string | number | boolean;

export interface DirectoryAdminSettings {
  workspace: string;
  sharing: DirectorySharingMode;
  externalSharing: ExternalDirectorySharingMode;
  directoryVisibility: "everyone" | "own_and_descendants" | "selected_departments";
  directoryVisibleDepartments: string[];
  visibleFields: DirectoryProfileField[];
  editableFields: DirectorySelfEditableField[];
  groupMembers: "organization" | "members";
  customAttributes: DirectoryAttributeDefinition[];
}

export const seatEvents: readonly EventDefinition[] = [{
  type: "organization.seats.changed",
  version: 1,
  resource: "organization.organization",
  description: "An administrator updated the organization's seat limit, enforcement mode or warning threshold.",
  data: {
    type: "object",
    required: ["limit", "enforcement", "warningPercent"],
    properties: {
      limit: { type: "integer", description: "Configured licensed seat limit (1 to 300)." },
      enforcement: { enum: [...seatEnforcements], description: "Whether the seat cap blocks or warns." },
      warningPercent: { type: "integer", description: "Utilization threshold percentage for warnings." },
    },
  },
}, {
  type: "organization.seats.threshold",
  version: 1,
  resource: "organization.organization",
  description: "The organization's licensed seat utilization crossed its warning threshold or seat limit.",
  data: {
    type: "object",
    required: ["activeSeats", "limit", "status"],
    properties: {
      activeSeats: { type: "integer", description: "Current active licensed seats." },
      limit: { type: "integer", description: "Configured licensed seat limit." },
      status: { enum: [...seatStatuses], description: "Current seat capacity status." },
    },
  },
}];

export const directoryAdminEvents: readonly EventDefinition[] = [{
  type: "organization.directory.settings.changed",
  version: 1,
  resource: "organization.directory",
  description: "An administrator changed the organization's employee directory sharing, field visibility or self-editability rules.",
  data: {
    type: "object",
    required: ["fields"],
    properties: {
      fields: { type: "array", items: { type: "string" }, description: "Which directory administration settings changed." },
    },
  },
}, {
  type: "organization.directory.attribute.changed",
  version: 1,
  resource: "organization.directory",
  description: "An administrator created, updated or deleted a custom employee directory attribute definition.",
  data: {
    type: "object",
    required: ["key", "action"],
    properties: {
      key: { type: "string", description: "The custom attribute key." },
      action: { enum: ["saved", "deleted"], description: "Whether the attribute definition was saved or deleted." },
    },
  },
}];
