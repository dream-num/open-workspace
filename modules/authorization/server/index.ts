import { accessSettingKeys, type AccessSetting, type Role } from "@open-workspace/core/access";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { ACCESS_REPOSITORY } from "./repository.ts";
import { createAuthorization, type AccessPolicy } from "./service.ts";

/*
 * Authorization (W5; AUTH-01 to AUTH-13, docs/design/permissions.md): roles and grants, the settings of a resource
 * with the folders' ceilings, and the organization's policy over them, answered for every module that registers a
 * type of resource. It imports no domain. The capabilities that use it are the modules' own (drive.access.*).
 */

const floorNames: Record<AccessSetting, string> = {
  "collaborators.view": "Seeing who has access", "collaborators.invite": "Adding people", copy: "Copying content",
  take_out: "Downloading, printing, exporting and making copies", comment: "Commenting",
};
const floorKey = (setting: AccessSetting) => `authorization.minimum.${setting.replace(".", "_")}`;

/** The organization's policy: how low each file setting may go, and whether a file may be shared with every member. */
const settings: ConfigDefinition[] = [
  ...accessSettingKeys.map((setting): ConfigDefinition => ({
    key: floorKey(setting), version: 1, type: "enum", label: `${floorNames[setting]}: at least`,
    description: `The lowest role a file's managers may allow for ${floorNames[setting].toLowerCase()}. Files set lower are held to it.`,
    options: ["viewer", "commenter", "editor", "manager"], default: "viewer", scopes: ["organization"], effect: "live",
  })),
  {
    key: "authorization.shareWithMembers", version: 1, type: "boolean", label: "Sharing with the whole organization",
    description: "Whether a file may be shared with every member of the organization at once. Guests are never part of it.",
    default: true, scopes: ["organization"], narrows: true, effect: "live",
  },
];

export const authorization: ServerModule = {
  manifest: {
    id: "authorization", version: "0.1.0", platform: PLATFORM_API, essential: true, requires: [ACCESS_REPOSITORY, CONFIGURATION], optional: [MEMBERSHIPS, EVENTS],
    provides: [AUTHORIZATION], configuration: settings,
    events: [{
      type: "authorization.access.changed", version: 1, description: "Who may do what to a resource changed: a grant was given, changed or removed, or a setting changed.",
      data: { type: "object", required: ["type", "resource"], properties: {
        type: { type: "string" }, resource: { type: "string" }, subject: { type: "object" }, role: { type: "string" }, removed: { type: "boolean" }, setting: { type: "string" }, value: { type: "string" },
        byAdministrator: { type: "boolean", description: "Done from Admin by one of the organization's administrators." }, locked: { type: "boolean" },
      } },
    }],
  },
  start(_context, services) {
    const configuration = services.get(CONFIGURATION);
    const memberships = services.find(MEMBERSHIPS);
    const events = services.find(EVENTS);
    const policy = async (workspace: string): Promise<AccessPolicy> => {
      const floors: AccessPolicy["floors"] = {};
      for (const setting of accessSettingKeys) floors[setting] = await configuration.value<Role>(floorKey(setting), placesOf(workspace)) ?? "viewer";
      return { floors, shareWithMembers: await configuration.value<boolean>("authorization.shareWithMembers", placesOf(workspace)) ?? true };
    };
    services.provide(AUTHORIZATION, createAuthorization({
      repository: services.get(ACCESS_REPOSITORY),
      groupsOf: (workspace, userId) => memberships?.groupsOf(workspace, userId) ?? Promise.resolve([]),
      isMember: async (workspace, userId) => !memberships || (await memberships.of(userId)).some((entry) => entry.id === workspace),
      policy,
      changed: async (context, resource, change) => { await events?.publish(context, "authorization.access.changed", { type: resource.type, resource: resource.id, ...change }, { subject: resource.id }); },
    }));
    return {};
  },
};
