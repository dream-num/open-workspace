import { randomUUID } from "node:crypto";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { departmentSettingKeys, directoryVisibilities, PROFILE_FIELD_MAX, type DirectoryVisibility } from "@open-workspace/core/departments";
import {
  DEFAULT_DIRECTORY_EDITABLE_FIELDS, DEFAULT_DIRECTORY_VISIBLE_FIELDS, DIRECTORY_ATTRIBUTE_KEY,
  directoryAdminEvents, directoryAttributeTypes, directoryAttributeVisibilities, directoryProfileFields,
  directorySelfEditableFields, directorySettingKeys, directorySharingModes, externalDirectorySharingModes,
  MAX_DIRECTORY_ATTRIBUTES, MAX_DIRECTORY_ATTRIBUTE_VALUE_LENGTH,
  type DirectoryAdminSettings, type DirectoryAttributeDefinition, type DirectoryAttributeType,
  type DirectoryAttributeValue, type DirectoryAttributeVisibility, type DirectoryProfileField,
  type DirectorySelfEditableField, type DirectorySharingMode, type ExternalDirectorySharingMode,
} from "@open-workspace/core/directory-admin";
import { RESERVED_CUSTOM_ATTRIBUTE_KEYS } from "@open-workspace/core/dynamic-groups";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { READING_LIMIT } from "@open-workspace/core/people";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import { matchMemberAdmin } from "./admin-scopes.ts";
import { dynamicGroupReferencedAttributes, syncDynamicGroups } from "./dynamic-groups.ts";
import type { MemberNews } from "./index.ts";
import type { OrganizationRepository } from "./repository.ts";

/*
 * Employee directory administration (BP38; ORG-BP-002):
 * - Directory sharing master switch (`organization.directorySharing`)
 * - External/guest directory sharing policy (`organization.directoryExternalSharing`)
 * - Profile field visibility (`organization.directoryVisibleFields`)
 * - Member self-profile editability (`organization.directoryEditableFields`)
 * - Custom directory attribute definitions (`workspace_directory_attributes`, migration 575)
 * - Per-member hide-from-directory toggle and extended profile fields (`phone`, `location`, `customAttributes`)
 */

export const directoryAdminSettings: ConfigDefinition[] = [{
  key: directorySettingKeys.sharing,
  version: 1,
  type: "enum",
  options: [...directorySharingModes],
  optionLabels: {
    enabled: "Enabled (members can browse the organization directory)",
    disabled: "Disabled (non-administrators see only themselves)",
  },
  label: "Employee directory sharing",
  description: "Controls whether non-administrator members can search and browse the organization's employee directory.",
  translations: {
    "zh-CN": {
      label: "员工通讯录共享",
      description: "控制非管理员成员是否可以搜索和浏览组织内的员工通讯录。",
      options: {
        enabled: "启用（成员可浏览组织通讯录）",
        disabled: "停用（非管理员仅可见本人）",
      },
    },
  },
  default: "enabled",
  scopes: ["organization"],
  effect: "live",
}, {
  key: directorySettingKeys.externalSharing,
  version: 1,
  type: "enum",
  options: [...externalDirectorySharingModes],
  optionLabels: {
    none: "Name only (hide email and profile details from guests)",
    organization_users: "Organization users in shared places (name, email, title, department)",
    all_contacts: "All shared directory contacts and visible fields",
  },
  label: "External directory sharing",
  description: "Controls what profile information external guests see for members they share documents, chats or events with.",
  translations: {
    "zh-CN": {
      label: "外部通讯录共享规则",
      description: "控制外部访客对其共享文档、会话或日程中的组织成员可见的资料范围。",
      options: {
        none: "仅姓名（对访客隐藏邮箱与详细资料）",
        organization_users: "共享协作中的组织成员（姓名、邮箱、职位、部门）",
        all_contacts: "所有共享联系人及可见字段",
      },
    },
  },
  default: "organization_users",
  scopes: ["organization"],
  effect: "live",
}, {
  key: directorySettingKeys.visibleFields,
  version: 1,
  type: "list",
  label: "Visible directory profile fields",
  description: "Profile fields visible to other members on directory cards: title, department, manager, phone, location, employeeId, costCenter, customAttributes.",
  translations: {
    "zh-CN": {
      label: "通讯录可见资料字段",
      description: "其他成员在通讯录名片上可见的资料字段：title、department、manager、phone、location、employeeId、costCenter、customAttributes。",
    },
  },
  default: [...DEFAULT_DIRECTORY_VISIBLE_FIELDS],
  scopes: ["organization"],
  effect: "live",
}, {
  key: directorySettingKeys.editableFields,
  version: 1,
  type: "list",
  label: "Self-editable directory profile fields",
  description: "Profile fields members are permitted to edit on their own directory profile: reading, title, phone, location.",
  translations: {
    "zh-CN": {
      label: "成员可自助编辑的资料字段",
      description: "允许成员自行编辑的个人通讯录字段：reading、title、phone、location。",
    },
  },
  default: [...DEFAULT_DIRECTORY_EDITABLE_FIELDS],
  scopes: ["organization"],
  effect: "live",
}];

const attributeSchema: JsonSchema = {
  type: "object",
  required: ["id", "workspaceId", "key", "label", "valueType", "visibility", "selfEditable", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" },
    workspaceId: { type: "string" },
    key: { type: "string" },
    label: { type: "string" },
    valueType: { enum: [...directoryAttributeTypes] },
    visibility: { enum: [...directoryAttributeVisibilities] },
    selfEditable: { type: "boolean" },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
  },
};

const directorySettingsSchema: JsonSchema = {
  type: "object",
  required: [
    "workspace", "sharing", "externalSharing", "directoryVisibility", "directoryVisibleDepartments",
    "visibleFields", "editableFields", "groupMembers", "customAttributes",
  ],
  properties: {
    workspace: { type: "string" },
    sharing: { enum: [...directorySharingModes] },
    externalSharing: { enum: [...externalDirectorySharingModes] },
    directoryVisibility: { enum: [...directoryVisibilities] },
    directoryVisibleDepartments: { type: "array", items: { type: "string" } },
    visibleFields: { type: "array", items: { enum: [...directoryProfileFields] } },
    editableFields: { type: "array", items: { enum: [...directorySelfEditableFields] } },
    groupMembers: { enum: ["organization", "members"] },
    customAttributes: { type: "array", items: attributeSchema },
  },
};

const validFieldList = <T extends string>(raw: unknown, allowed: readonly T[], fallback: readonly T[]): T[] => {
  if (!Array.isArray(raw)) return [...fallback];
  const allowedSet = new Set<string>(allowed);
  return [...new Set(raw.filter((item): item is T => typeof item === "string" && allowedSet.has(item)))];
};

function validateAttributeValue(def: DirectoryAttributeDefinition, raw: unknown): DirectoryAttributeValue {
  if (def.valueType === "boolean") {
    if (typeof raw !== "boolean") throw new WorkspaceError("invalid_input", `Attribute "${def.key}" requires a boolean value.`);
    return raw;
  }
  if (def.valueType === "number") {
    if (typeof raw !== "number" || !Number.isFinite(raw)) throw new WorkspaceError("invalid_input", `Attribute "${def.key}" requires a finite number.`);
    return raw;
  }
  if (typeof raw !== "string") throw new WorkspaceError("invalid_input", `Attribute "${def.key}" requires a text value.`);
  const trimmed = raw.trim();
  if (trimmed.length > MAX_DIRECTORY_ATTRIBUTE_VALUE_LENGTH) {
    throw new WorkspaceError("invalid_input", `Attribute "${def.key}" must be at most ${MAX_DIRECTORY_ATTRIBUTE_VALUE_LENGTH} characters.`);
  }
  if (def.valueType === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new WorkspaceError("invalid_input", `Attribute "${def.key}" requires an ISO date (YYYY-MM-DD).`);
  }
  return trimmed;
}

export function createDirectoryAdmin(options: {
  repository: OrganizationRepository;
  configuration?: ConfigurationService;
  events?: Events;
  memberNews: MemberNews;
  now?: () => number;
}) {
  const { repository, configuration, events, memberNews } = options;
  const now = options.now ?? Date.now;

  async function effectiveSettings(workspace: string): Promise<DirectoryAdminSettings> {
    const at = { organization: workspace };
    const [rawSharing, rawExternal, rawVisible, rawEditable, rawDeptVis, rawDeptList, org, customAttributes] = await Promise.all([
      configuration?.value<string>(directorySettingKeys.sharing, at).catch(() => undefined),
      configuration?.value<string>(directorySettingKeys.externalSharing, at).catch(() => undefined),
      configuration?.value<string[]>(directorySettingKeys.visibleFields, at).catch(() => undefined),
      configuration?.value<string[]>(directorySettingKeys.editableFields, at).catch(() => undefined),
      configuration?.value<string>(departmentSettingKeys.directoryVisibility, at).catch(() => undefined),
      configuration?.value<string[]>(departmentSettingKeys.directoryVisibleDepartments, at).catch(() => undefined),
      repository.organization(workspace),
      repository.directoryAttributes(workspace),
    ]);
    const sharing: DirectorySharingMode = rawSharing === "disabled" ? "disabled" : "enabled";
    const externalSharing: ExternalDirectorySharingMode =
      rawExternal === "none" || rawExternal === "all_contacts" ? rawExternal : "organization_users";
    const directoryVisibility: DirectoryVisibility =
      rawDeptVis === "own_and_descendants" || rawDeptVis === "selected_departments" ? rawDeptVis : "everyone";
    const directoryVisibleDepartments = Array.isArray(rawDeptList)
      ? rawDeptList.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    return {
      workspace,
      sharing,
      externalSharing,
      directoryVisibility,
      directoryVisibleDepartments,
      visibleFields: validFieldList(rawVisible, directoryProfileFields, DEFAULT_DIRECTORY_VISIBLE_FIELDS),
      editableFields: validFieldList(rawEditable, directorySelfEditableFields, DEFAULT_DIRECTORY_EDITABLE_FIELDS),
      groupMembers: org?.groupMembers === "members" ? "members" : "organization",
      customAttributes,
    };
  }

  const requireOrgAdmin = (context: ExecutionContext, message: string) => {
    if (!administers(context.role) && !context.scopes.includes("admin")) {
      throw new WorkspaceError("forbidden", message);
    }
  };

  const capabilities: Capability[] = [{
    definition: {
      id: "organization.directory.settings.get",
      version: 1,
      module: "organization",
      kind: "query",
      effect: "none",
      idempotent: true,
      openWorld: false,
      execution: "inline",
      channels: ["http", "mcp", "cli", "automation"],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "organization.directory" }],
      description: "Reads the organization's employee directory administration settings: directory sharing toggle, external guest sharing policy, visible profile fields, self-editable profile fields, department directory visibility and custom directory attribute definitions.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: directorySettingsSchema,
    } satisfies CapabilityDefinition,
    run: async (_input, context) => {
      if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests cannot read employee directory administration settings.");
      const settings = await effectiveSettings(context.workspace);
      const isAdmin = administers(context.role) || context.scopes.includes("admin");
      return {
        ...settings,
        customAttributes: isAdmin
          ? settings.customAttributes
          : settings.customAttributes.filter((attr) => attr.visibility === "organization" || attr.selfEditable),
      };
    },
  }, {
    definition: {
      id: "organization.directory.settings.update",
      version: 1,
      module: "organization",
      kind: "command",
      effect: "write",
      idempotent: true,
      openWorld: false,
      execution: "inline",
      channels: ["http", "cli"],
      leftOut: administrationLeftOut,
      administrative: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "set_policy", resource: "organization.directory" }],
      description: "Updates the organization's employee directory administration rules: directory sharing, external guest sharing, visible profile fields, member self-editable fields, and department directory visibility. For organization administrators.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          sharing: { enum: [...directorySharingModes], description: "enabled lets members browse the directory; disabled restricts non-admins to themselves." },
          externalSharing: { enum: [...externalDirectorySharingModes], description: "What guests see for members in shared places." },
          directoryVisibility: { enum: [...directoryVisibilities], description: "Department directory visibility scope." },
          directoryVisibleDepartments: { type: "array", items: { type: "string" }, description: "Department IDs visible when directoryVisibility is selected_departments." },
          visibleFields: { type: "array", items: { enum: [...directoryProfileFields] }, description: "Profile fields visible to other members on directory cards." },
          editableFields: { type: "array", items: { enum: [...directorySelfEditableFields] }, description: "Profile fields members may self-edit." },
        },
      },
      output: directorySettingsSchema,
    } satisfies CapabilityDefinition,
    run: async (rawInput, context) => {
      requireOrgAdmin(context, "Only organization administrators can update directory settings.");
      if (!configuration) throw new WorkspaceError("not_configured", "Configuration service is unavailable.");
      const input = rawInput as {
        sharing?: DirectorySharingMode;
        externalSharing?: ExternalDirectorySharingMode;
        directoryVisibility?: DirectoryVisibility;
        directoryVisibleDepartments?: string[];
        visibleFields?: DirectoryProfileField[];
        editableFields?: DirectorySelfEditableField[];
      };
      const changes: Record<string, string | string[]> = {};
      const changedFields: string[] = [];

      if (input.sharing !== undefined) {
        if (!directorySharingModes.includes(input.sharing)) throw new WorkspaceError("invalid_input", "Invalid directory sharing mode.");
        changes[directorySettingKeys.sharing] = input.sharing;
        changedFields.push("sharing");
      }
      if (input.externalSharing !== undefined) {
        if (!externalDirectorySharingModes.includes(input.externalSharing)) throw new WorkspaceError("invalid_input", "Invalid external directory sharing mode.");
        changes[directorySettingKeys.externalSharing] = input.externalSharing;
        changedFields.push("externalSharing");
      }
      if (input.directoryVisibility !== undefined) {
        if (!directoryVisibilities.includes(input.directoryVisibility)) throw new WorkspaceError("invalid_input", "Invalid department directory visibility.");
        changes[departmentSettingKeys.directoryVisibility] = input.directoryVisibility;
        changedFields.push("directoryVisibility");
      }
      if (input.directoryVisibleDepartments !== undefined) {
        changes[departmentSettingKeys.directoryVisibleDepartments] = [...new Set(input.directoryVisibleDepartments.map((id) => id.trim()).filter(Boolean))];
        changedFields.push("directoryVisibleDepartments");
      }
      if (input.visibleFields !== undefined) {
        const allowed = new Set<string>(directoryProfileFields);
        for (const field of input.visibleFields) {
          if (!allowed.has(field)) throw new WorkspaceError("invalid_input", `Unknown visible profile field "${field}".`);
        }
        changes[directorySettingKeys.visibleFields] = [...new Set(input.visibleFields)];
        changedFields.push("visibleFields");
      }
      if (input.editableFields !== undefined) {
        const allowed = new Set<string>(directorySelfEditableFields);
        for (const field of input.editableFields) {
          if (!allowed.has(field)) throw new WorkspaceError("invalid_input", `Unknown self-editable profile field "${field}".`);
        }
        const referenced = await dynamicGroupReferencedAttributes(repository, context.workspace);
        for (const field of input.editableFields) {
          if ((field === "title" || field === "location") && referenced.attributes.has(field)) {
            throw new WorkspaceError(
              "conflict",
              `Field "${field}" is used by an active dynamic group rule and cannot be made self-editable.`,
            );
          }
        }
        changes[directorySettingKeys.editableFields] = [...new Set(input.editableFields)];
        changedFields.push("editableFields");
      }
      if (changedFields.length === 0) {
        throw new WorkspaceError("invalid_input", "Specify at least one directory setting to update.");
      }

      const at = { organization: context.workspace };
      const requests = await Promise.all(
        Object.entries(changes).map(async ([key, value]) => {
          const current = await configuration.stored(key, "organization", at);
          return { key, value, expectedVersion: current.version, actor: context.actor.id };
        }),
      );
      await configuration.changeMany("organization", at, requests, context);
      await events?.publish(context, directoryAdminEvents[0].type, { fields: changedFields }, { subject: context.workspace });
      return effectiveSettings(context.workspace);
    },
  }, {
    definition: {
      id: "organization.directory.attribute.list",
      version: 1,
      module: "organization",
      kind: "query",
      effect: "none",
      idempotent: true,
      openWorld: false,
      execution: "inline",
      channels: ["http", "mcp", "cli", "automation"],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "organization.directory" }],
      description: "Lists custom employee directory attribute definitions for the organization, with each attribute's key, label, value type, visibility and whether members may self-edit it.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "array", items: attributeSchema },
    } satisfies CapabilityDefinition,
    run: async (_input, context) => {
      if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests cannot list custom directory attributes.");
      const all = await repository.directoryAttributes(context.workspace);
      const isAdmin = administers(context.role) || context.scopes.includes("admin");
      return isAdmin ? all : all.filter((attr) => attr.visibility === "organization" || attr.selfEditable);
    },
  }, {
    definition: {
      id: "organization.directory.attribute.save",
      version: 1,
      module: "organization",
      kind: "command",
      effect: "write",
      idempotent: true,
      openWorld: false,
      execution: "inline",
      channels: ["http", "cli"],
      leftOut: administrationLeftOut,
      administrative: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "organization.directory" }],
      description: "Creates or updates a custom employee directory attribute definition (key, label, valueType, visibility and selfEditable) for the organization. Up to 50 custom attributes per organization. For organization administrators.",
      input: {
        type: "object",
        required: ["key", "label"],
        additionalProperties: false,
        properties: {
          key: { type: "string", minLength: 2, maxLength: 48, pattern: "^[a-z][a-z0-9_]{1,47}$", description: "Stable lower-case key, such as badge_number or desk_floor." },
          label: { type: "string", minLength: 1, maxLength: 80, description: "Human-readable label shown in Admin and on directory cards." },
          valueType: { enum: [...directoryAttributeTypes], description: "text, number, boolean or date (YYYY-MM-DD). Defaults to text." },
          visibility: { enum: [...directoryAttributeVisibilities], description: "organization (visible to all non-guest members) or admins_only." },
          selfEditable: { type: "boolean", description: "Whether members may edit this attribute on their own profile." },
        },
      },
      output: attributeSchema,
    } satisfies CapabilityDefinition,
    run: async (rawInput, context) => {
      requireOrgAdmin(context, "Only organization administrators can manage custom directory attributes.");
      const input = rawInput as {
        key: string;
        label: string;
        valueType?: DirectoryAttributeType;
        visibility?: DirectoryAttributeVisibility;
        selfEditable?: boolean;
      };
      const attrKey = input.key.trim().toLowerCase();
      if (!DIRECTORY_ATTRIBUTE_KEY.test(attrKey) || RESERVED_CUSTOM_ATTRIBUTE_KEYS.has(attrKey)) {
        throw new WorkspaceError("invalid_input", "Attribute key must be 2 to 48 lower-case letters, digits or underscores starting with a letter, and cannot be a reserved JavaScript property name.");
      }
      const label = input.label.trim();
      if (!label || label.length > 80) throw new WorkspaceError("invalid_input", "Attribute label is required (at most 80 characters).");
      const valueType: DirectoryAttributeType = input.valueType ?? "text";
      if (!directoryAttributeTypes.includes(valueType)) throw new WorkspaceError("invalid_input", "Invalid attribute value type.");
      const visibility: DirectoryAttributeVisibility = input.visibility ?? "organization";
      if (!directoryAttributeVisibilities.includes(visibility)) throw new WorkspaceError("invalid_input", "Invalid attribute visibility.");
      const selfEditable = Boolean(input.selfEditable);

      return repository.atomically(async (store) => {
        if (selfEditable) {
          const referenced = await dynamicGroupReferencedAttributes(store, context.workspace);
          if (referenced.customKeys.has(attrKey)) {
            throw new WorkspaceError(
              "conflict",
              `Custom attribute "${attrKey}" is used by an active dynamic group rule and cannot be made self-editable.`,
            );
          }
        }
        const existing = await store.directoryAttribute(context.workspace, attrKey);
        if (!existing) {
          const current = await store.directoryAttributes(context.workspace);
          if (current.length >= MAX_DIRECTORY_ATTRIBUTES) {
            throw new WorkspaceError("conflict", `An organization may define at most ${MAX_DIRECTORY_ATTRIBUTES} custom directory attributes.`);
          }
        }
        const timestamp = now();
        const saved: DirectoryAttributeDefinition = {
          id: existing?.id ?? randomUUID(),
          workspaceId: context.workspace,
          key: attrKey,
          label,
          valueType,
          visibility,
          selfEditable,
          createdAt: existing?.createdAt ?? timestamp,
          updatedAt: timestamp,
        };
        await store.putDirectoryAttribute(saved);
        if (existing?.selfEditable && !selfEditable) {
          await syncDynamicGroups(store, context.workspace, timestamp);
        }
        await events?.publish(context, directoryAdminEvents[1].type, { key: attrKey, action: "saved" }, { subject: attrKey });
        return saved;
      });
    },
  }, {
    definition: {
      id: "organization.directory.attribute.delete",
      version: 1,
      module: "organization",
      kind: "command",
      effect: "destructive",
      idempotent: true,
      openWorld: false,
      execution: "inline",
      channels: ["http", "cli"],
      leftOut: administrationLeftOut,
      administrative: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "delete", resource: "organization.directory" }],
      description: "Deletes a custom employee directory attribute definition from the organization by key. For organization administrators.",
      input: {
        type: "object",
        required: ["key"],
        additionalProperties: false,
        properties: {
          key: { type: "string", minLength: 2, maxLength: 48, description: "The custom attribute key to delete." },
        },
      },
      output: {
        type: "object",
        required: ["key", "deleted"],
        properties: {
          key: { type: "string" },
          deleted: { type: "boolean" },
        },
      },
    } satisfies CapabilityDefinition,
    run: async (rawInput, context) => {
      requireOrgAdmin(context, "Only organization administrators can delete custom directory attributes.");
      const attrKey = String((rawInput as { key: string }).key ?? "").trim().toLowerCase();
      return repository.atomically(async (store) => {
        const referenced = await dynamicGroupReferencedAttributes(store, context.workspace);
        if (referenced.customKeys.has(attrKey)) {
          throw new WorkspaceError(
            "conflict",
            `Custom attribute "${attrKey}" is used by an active dynamic group rule and cannot be deleted.`,
          );
        }
        const removed = await store.removeDirectoryAttribute(context.workspace, attrKey);
        if (!removed) throw new WorkspaceError("not_found", `Custom directory attribute "${attrKey}" does not exist.`);
        await events?.publish(context, directoryAdminEvents[1].type, { key: attrKey, action: "deleted" }, { subject: attrKey });
        return { key: attrKey, deleted: true };
      });
    },
  }, {
    definition: {
      id: "organization.directory.profile.update",
      version: 1,
      module: "organization",
      kind: "command",
      effect: "write",
      idempotent: true,
      openWorld: false,
      execution: "inline",
      channels: ["http", "mcp", "cli", "automation"],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "organization.directory", reaches: ["people"] }],
      description: "Updates a member's employee directory profile fields (reading, title, phone, location, hiddenFromDirectory and customAttributes). Organization administrators and delegated department administrators in scope may edit any field; members editing their own profile are governed by organization.directoryEditableFields and each custom attribute's selfEditable flag.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          userId: { type: "string", description: "Target member user id; defaults to the caller when omitted." },
          reading: { type: ["string", "null"], maxLength: READING_LIMIT, description: "Name reading (pinyin, kana or romanization); empty or null clears it." },
          title: { type: ["string", "null"], maxLength: PROFILE_FIELD_MAX, description: "Job title; empty or null clears it." },
          phone: { type: ["string", "null"], maxLength: 60, description: "Work phone number; empty or null clears it." },
          location: { type: ["string", "null"], maxLength: PROFILE_FIELD_MAX, description: "Office or work location; empty or null clears it." },
          hiddenFromDirectory: { type: "boolean", description: "Administrator-only flag to hide or show this member in non-admin directory search and cards." },
          customAttributes: {
            type: "object",
            additionalProperties: { type: ["string", "number", "boolean", "null"] },
            description: "Map of custom directory attribute key to value (null removes a key).",
          },
        },
      },
      output: {
        type: "object",
        required: ["userId", "hiddenFromDirectory"],
        properties: {
          userId: { type: "string" },
          reading: { type: "string" },
          title: { type: "string" },
          phone: { type: "string" },
          location: { type: "string" },
          hiddenFromDirectory: { type: "boolean" },
          customAttributes: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] } },
        },
      },
    } satisfies CapabilityDefinition,
    run: async (rawInput, context) => {
      const input = rawInput as {
        userId?: string;
        reading?: string | null;
        title?: string | null;
        phone?: string | null;
        location?: string | null;
        hiddenFromDirectory?: boolean;
        customAttributes?: Record<string, DirectoryAttributeValue | null>;
      };
      if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests cannot edit employee directory profiles.");
      const targetUserId = input.userId?.trim() || context.actor.id;
      const isSelf = targetUserId === context.actor.id;
      const orgAdmin = administers(context.role) || context.scopes.includes("admin");
      let delegated = false;
      if (!orgAdmin && !isSelf) {
        const matched = await matchMemberAdmin(repository, context.workspace, context.actor.id, targetUserId, "people.manage");
        if (!matched) throw new WorkspaceError("forbidden", "You do not have permission to edit that member's directory profile.");
        noteAudit(context, { adminScope: matched });
        delegated = true;
      }
      const isAdminEditor = orgAdmin || delegated;

      const settings = await effectiveSettings(context.workspace);
      const editableSet = new Set<string>(settings.editableFields);
      const defsByKey = new Map(settings.customAttributes.map((attr) => [attr.key, attr]));

      if (!isAdminEditor) {
        if (input.hiddenFromDirectory !== undefined) {
          throw new WorkspaceError("forbidden", "Only administrators can hide or unhide a member in the employee directory.");
        }
        const referenced = await dynamicGroupReferencedAttributes(repository, context.workspace);
        if (input.reading !== undefined && !editableSet.has("reading")) {
          throw new WorkspaceError("forbidden", "Your organization does not allow members to edit their own name reading.");
        }
        if (input.title !== undefined && (!editableSet.has("title") || referenced.attributes.has("title"))) {
          throw new WorkspaceError("forbidden", "Your organization does not allow members to edit their own job title.");
        }
        if (input.phone !== undefined && !editableSet.has("phone")) {
          throw new WorkspaceError("forbidden", "Your organization does not allow members to edit their own phone number.");
        }
        if (input.location !== undefined && (!editableSet.has("location") || referenced.attributes.has("location"))) {
          throw new WorkspaceError("forbidden", "Your organization does not allow members to edit their own work location.");
        }
        if (input.customAttributes !== undefined) {
          for (const rawKey of Object.keys(input.customAttributes)) {
            const attrKey = rawKey.trim().toLowerCase();
            if (referenced.customKeys.has(attrKey)) {
              throw new WorkspaceError("forbidden", `Custom attribute "${attrKey}" is used by a dynamic group rule and can only be edited by administrators.`);
            }
          }
        }
      }

      const cleanText = (val: string | null | undefined, label: string, max: number): string | null | undefined => {
        if (val === undefined) return undefined;
        if (val === null) return null;
        const trimmed = val.trim();
        if (!trimmed) return null;
        if (trimmed.length > max) throw new WorkspaceError("invalid_input", `${label} must be at most ${max} characters.`);
        return trimmed;
      };
      const reading = cleanText(input.reading, "Reading", READING_LIMIT);
      const title = cleanText(input.title, "Title", PROFILE_FIELD_MAX);
      const phone = cleanText(input.phone, "Phone", 60);
      const location = cleanText(input.location, "Location", PROFILE_FIELD_MAX);

      return repository.atomically(async (store) => {
        const member = await store.member(context.workspace, targetUserId);
        if (!member) throw new WorkspaceError("not_found", "That person is not a member of this organization.");

        let nextCustom: Record<string, DirectoryAttributeValue> | undefined;
        if (input.customAttributes !== undefined) {
          nextCustom = { ...(member.customAttributes ?? {}) };
          for (const [rawKey, rawVal] of Object.entries(input.customAttributes)) {
            const attrKey = rawKey.trim().toLowerCase();
            const def = defsByKey.get(attrKey);
            if (!def) throw new WorkspaceError("invalid_input", `Unknown custom directory attribute "${rawKey}".`);
            if (!isAdminEditor && !def.selfEditable) {
              throw new WorkspaceError("forbidden", `Custom attribute "${def.label}" (${def.key}) can only be edited by administrators.`);
            }
            if (rawVal === null || rawVal === "") {
              delete nextCustom[attrKey];
            } else {
              nextCustom[attrKey] = validateAttributeValue(def, rawVal);
            }
          }
        }

        if (reading !== undefined) await store.setReading(context.workspace, targetUserId, reading ?? undefined);
        if (title !== undefined) await store.updateMemberProfile(context.workspace, targetUserId, { title });
        if (phone !== undefined || location !== undefined || input.hiddenFromDirectory !== undefined || nextCustom !== undefined) {
          await store.updateDirectoryProfile(context.workspace, targetUserId, {
            ...(phone !== undefined ? { phone } : {}),
            ...(location !== undefined ? { location } : {}),
            ...(input.hiddenFromDirectory !== undefined ? { hiddenFromDirectory: input.hiddenFromDirectory } : {}),
            ...(nextCustom !== undefined ? { customAttributes: Object.keys(nextCustom).length > 0 ? nextCustom : null } : {}),
          });
        }
        if (title !== undefined || location !== undefined || nextCustom !== undefined) {
          await syncDynamicGroups(store, context.workspace, now());
        }

        const updated = (await store.member(context.workspace, targetUserId))!;
        await memberNews(context, "organization.member.changed", {
          userId: targetUserId,
          ...(reading !== undefined ? { reading: reading ?? "" } : {}),
          ...(title !== undefined ? { title } : {}),
        });
        const visibleCustom: Record<string, DirectoryAttributeValue> = {};
        if (updated.customAttributes) {
          for (const [attrKey, val] of Object.entries(updated.customAttributes)) {
            const def = defsByKey.get(attrKey);
            if (!def) continue;
            if (isAdminEditor || def.visibility === "organization" || (isSelf && def.selfEditable)) {
              visibleCustom[attrKey] = val;
            }
          }
        }
        return {
          userId: updated.userId,
          ...(updated.reading ? { reading: updated.reading } : {}),
          ...(updated.title ? { title: updated.title } : {}),
          ...(updated.phone ? { phone: updated.phone } : {}),
          ...(updated.location ? { location: updated.location } : {}),
          hiddenFromDirectory: Boolean(updated.hiddenFromDirectory),
          ...(Object.keys(visibleCustom).length > 0 ? { customAttributes: visibleCustom } : {}),
        };
      });
    },
  }];

  return { effectiveSettings, capabilities };
}

export type DirectoryAdmin = ReturnType<typeof createDirectoryAdmin>;
