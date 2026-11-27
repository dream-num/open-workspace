import { accessSettingKeys, roles, type AccessSetting, type Role, type Subject } from "@open-workspace/core/access";
import { administrationLeftOut, type CapabilityDefinition } from "@open-workspace/core/capability";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { ACCESS_REASONS } from "@open-workspace/server-core/access-reasons";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { taskResourceResolver } from "@open-workspace/server-core/tasks/capabilities";
import { TASKS } from "@open-workspace/server-core/tasks";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { SERVICE_ACCOUNTS } from "@open-workspace/server-core/service-accounts";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { BROWSER_KEYS } from "@open-workspace/server-core/browsers";
import { protectionEvent } from "@open-workspace/core/protection";
import { protectionOf } from "./protection.ts";
import { ACCESS_REPOSITORY } from "./repository.ts";
import { createAuthorization, initialAgentTargets, type AccessPolicy } from "./service.ts";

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

/**
 * What one subject was given by name, for the organization's administrators: the one question about access that is
 * not about a resource, so no module's own capability answers it. Admin lists a service account's reach with it
 * (decision 0056). It names resources and roles and opens none of them.
 */
const grantList: CapabilityDefinition = {
  id: "authorization.grant.list", version: 1, module: "authorization", kind: "query", effect: "none", idempotent: true, execution: "inline", openWorld: false,
  acts: [{ act: "read", resource: "authorization.grant" }],
  administrative: true, audited: true, channels: ["http", "cli"], leftOut: administrationLeftOut, requires: { scopes: ["read"] },
  description: "Lists every resource of the caller's organization that one subject was given a role on by name: a person, a service account or a group. For the organization's administrators; it names each resource's type and id with the role, and opens none of them.",
  input: {
    type: "object", required: ["subject"], additionalProperties: false,
    properties: {
      subject: {
        type: "object", required: ["kind", "id"], additionalProperties: false, description: "Who the grants name: a person or a service account as user, or a group.",
        properties: { kind: { enum: ["user", "group"] }, id: { type: "string", minLength: 1, description: "The person's, the service account's or the group's id." } },
      },
    },
  },
  output: {
    type: "object", required: ["grants"], additionalProperties: false,
    properties: {
      grants: {
        type: "array", items: {
          type: "object", required: ["type", "id", "role"], additionalProperties: false,
          properties: { type: { type: "string", description: "The resource's type, such as drive.file." }, id: { type: "string" }, role: { enum: [...roles] } },
        },
      },
    },
  },
};

export const authorization: ServerModule = {
  manifest: {
    id: "authorization", version: "0.1.0", platform: PLATFORM_API, essential: true, requires: [ACCESS_REPOSITORY, CONFIGURATION], optional: [CAPABILITIES, TASKS, MEMBERSHIPS, EVENTS, SERVICE_ACCOUNTS, AGENT_ACCOUNTS, BROWSER_KEYS, AUDIT_LOG, ACCESS_REASONS, SERVER_SKILLS],
    provides: [AUTHORIZATION], configuration: settings,
    events: [protectionEvent, {
      type: "authorization.access.changed", version: 1, description: "Who may do what to a resource changed: a grant was given, changed or removed, or a setting changed.",
      data: { type: "object", required: ["type", "resource"], properties: {
        type: { type: "string" }, resource: { type: "string" }, subject: { type: "object" }, role: { type: "string" }, removed: { type: "boolean" }, setting: { type: "string" }, value: { type: "string" },
        byAdministrator: { type: "boolean", description: "Done from Admin by one of the organization's administrators." }, locked: { type: "boolean" },
      } },
    }],
  },
  start(_context, services) {
    // Its skills for agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("authorization", new URL("../skills/", import.meta.url));
    const configuration = services.get(CONFIGURATION);
    const memberships = services.find(MEMBERSHIPS);
    const events = services.find(EVENTS);
    // Present where the deployment has accounts: the accounts module keeps the organization's service accounts.
    const serviceAccounts = services.find(SERVICE_ACCOUNTS);
    // And the accounts of people's agents, which a call names on the person it acts for (decision 0032).
    const agentAccounts = services.find(AGENT_ACCOUNTS);
    const policy = async (workspace: string): Promise<AccessPolicy> => {
      const floors: AccessPolicy["floors"] = {};
      for (const setting of accessSettingKeys) floors[setting] = await configuration.value<Role>(floorKey(setting), placesOf(workspace)) ?? "viewer";
      return { floors, shareWithMembers: await configuration.value<boolean>("authorization.shareWithMembers", placesOf(workspace)) ?? true };
    };
    const repository = services.get(ACCESS_REPOSITORY);
    const base = createAuthorization({
      repository,
      groupsOf: (workspace, userId) => memberships?.groupsOf(workspace, userId) ?? Promise.resolve([]),
      isMember: async (workspace, userId) => !memberships || (await memberships.of(userId)).some((entry) => entry.id === workspace),
      // A disabled account may still be given a role: it is refused at the door, and the role waits for it.
      isServiceAccount: async (workspace, id) => (await serviceAccounts?.of(id))?.workspace === workspace,
      policy,
      ...(agentAccounts ? { agentAccount: (workspace: string, id: string) => agentAccounts.of(workspace, id) } : {}),
      changed: async (context, resource, change) => { await events?.publish(context, "authorization.access.changed", { type: resource.type, resource: resource.id, ...change }, { subject: resource.id }); },
    });
    // Protection as a policy extension (EN2, decision 0044): approved browsers, kept by the identity module.
    const protection = protectionOf({ repository, service: base, browsers: services.find(BROWSER_KEYS), audit: services.find(AUDIT_LOG), events });
    const service = protection.extend(base);
    // The directory grants read access to active members of the current organization.
    if (memberships) service.register({
      type: "organization.organization",
      async resolve(workspace, ids, context) {
        if (workspace !== context.workspace || !ids.includes(workspace)) return new Map();
        const member = context.actor.kind === "person" && (await memberships.of(context.actor.id)).some(entry => entry.id === workspace);
        if (!member && context.actor.kind !== "service") return new Map();
        return new Map([[workspace, { owner: workspace, parents: [], boundary: { id: workspace, role: member ? "viewer" : undefined } }]]);
      },
    });
    // Why someone can or cannot (ENT-045): the protection above a file and the person's approved browsers.
    services.find(ACCESS_REASONS)?.register({ reasons: (workspace, user, resource) => protection.reasons(workspace, user, resource) });
    services.provide(AUTHORIZATION, service);
    const registry = services.find(CAPABILITIES);
    const tasks = services.find(TASKS);
    if (tasks) {
      service.register(taskResourceResolver(tasks));
      if (registry) tasks.registerAgentCheck(registry.recheckTask);
    }
    registry?.registerAgentResources({
      covers: service.grantCovers!, targets: initialAgentTargets,
      async audience(capability, input, workspace, audience) {
        // Calendar creates invitations for precisely these member IDs. Updates can also notify earlier guests.
        if (capability !== "calendar.event.create" || !Array.isArray(input.attendees) || !input.attendees.length
          || !input.attendees.every(id => typeof id === "string") || !memberships) return false;
        const attendees = input.attendees;
        const roles = await memberships.roles?.(workspace, attendees);
        return attendees.every(id => roles?.has(id) && (audience === "organization" ? roles.get(id) !== "guest" : audience.includes(id)));
      },
    });
    const capabilities: Capability[] = [{
      definition: grantList,
      run: (async (input: { subject: Subject }, context) => ({ grants: await service.grantedTo!(context, input.subject) })) as Capability["run"],
    }, ...protection.capabilities];
    return { capabilities };
  },
};
