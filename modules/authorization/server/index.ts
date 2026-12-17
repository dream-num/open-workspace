import { accessSettingKeys, ORGANIZATION_ROLE_SUBJECT, roles, type AccessSetting, type Role, type Subject } from "@open-workspace/core/access";
import { administrationLeftOut, type CapabilityDefinition } from "@open-workspace/core/capability";
import { translateSettings, type ConfigDefinition } from "@open-workspace/core/configuration";
import { ACCESS_REASONS } from "@open-workspace/server-core/access-reasons";
import { ADMIN_PRIVILEGES } from "@open-workspace/server-core/admin-roles";
import { AUDIENCE_DEFAULTS } from "@open-workspace/core/audience";
import { TARGET_AUDIENCE_SUBJECT } from "@open-workspace/core/groups";
import { hkdfSync } from "node:crypto";
import { join } from "node:path";
import { secretKey } from "@open-workspace/server-core/config/secrets";
import { AUDIENCES } from "@open-workspace/server-core/audiences";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { taskResourceResolver } from "@open-workspace/server-core/tasks/capabilities";
import { TASKS } from "@open-workspace/server-core/tasks";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { ORGANIZATION_ROLES } from "@open-workspace/server-core/org-roles";
import { TRUSTED_DOMAINS } from "@open-workspace/server-core/trusted-domains";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { SERVICE_ACCOUNTS } from "@open-workspace/server-core/service-accounts";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import { AGENT_DELEGATIONS } from "@open-workspace/server-core/agent-delegations";
import { AWAY_DELEGATE_PORT, CALENDAR_OOO_PORT } from "@open-workspace/server-core/approvals";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { BROWSER_KEYS } from "@open-workspace/server-core/browsers";
import { DECISION_GOAL_CAPABILITIES, GOAL_INITIATION_POLICY_RESOURCE_TYPE } from "@open-workspace/core/decision-goals";
import { DECISION_RIGHTS_PORT, GOAL_INITIATION_POLICY_PORT } from "@open-workspace/server-core/decisions";
import { PART_CHANGED, partChanges } from "@open-workspace/core/parts";
import { protectionEvent } from "@open-workspace/core/protection";
import { withinAudience } from "./audience.ts";
import { AUDIENCE_REUSE_SECONDS, audienceChanges, createAudiences } from "./audiences.ts";
import {
  DECISION_RIGHTS_ADMIN_CAPABILITY_IDS,
  decisionRightsCapabilities,
  decisionRightsEvents,
} from "./decision-rights-capabilities.ts";
import { DECISION_RIGHTS_REPOSITORY, memoryDecisionRightsRepository } from "./decision-rights-repository.ts";
import { registerDecisionRightsRoutes } from "./decision-rights-routes.ts";
import {
  createDecisionRightsService,
  DECISION_RIGHTS_MANAGE_PRIVILEGE,
  DECISION_RIGHTS_RESOURCE,
} from "./decision-rights-service.ts";
import { GOAL_INITIATION_POLICY_REPOSITORY, memoryGoalInitiationPolicyRepository } from "./goal-policy-repository.ts";
import { createGoalInitiationPolicyService, goalPolicyEvents } from "./goal-policy-service.ts";
import { protectionOf } from "./protection.ts";
import { ACCESS_REPOSITORY } from "./repository.ts";
import { createAccessReview } from "./review.ts";
import { createAuthorization, initialAgentTargets, type AccessPolicy } from "./service.ts";
import settingsZhCN from "./settings.zh-CN.ts";

/*
 * Authorization (W5; AUTH-01 to AUTH-13, docs/design/permissions.md): roles and grants, the settings of a resource
 * with the folders' ceilings, and the organization's policy over them, answered for every module that registers a
 * type of resource. It imports no domain. The capabilities that use it are the modules' own (drive.access.*).
 */

const POLICY_TTL_MS = 5_000;
const POLICY_CACHE_MAX = 10_000;

/**
 * Epoch-guarded workspace access-policy cache: coalesces concurrent loads per workspace, caps cache size,
 * and refuses to cache results from any load started before an invalidation (preventing in-flight cache
 * poisoning when an administrator tightens a policy mid-read).
 */
export function createPolicyCache<T>(
  load: (workspace: string) => Promise<T>,
  options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
) {
  const ttlMs = options.ttlMs ?? POLICY_TTL_MS;
  const maxEntries = options.maxEntries ?? POLICY_CACHE_MAX;
  const clock = options.now ?? Date.now;
  let epoch = 0;
  const entries = new Map<string, { value: T; expiresAt: number }>();
  const pending = new Map<string, Promise<T>>();

  function invalidate(workspace?: string) {
    epoch += 1;
    if (workspace) {
      entries.delete(workspace);
      pending.delete(workspace);
    } else {
      entries.clear();
      pending.clear();
    }
  }

  async function get(workspace: string): Promise<T> {
    const now = clock();
    const cached = entries.get(workspace);
    if (cached && cached.expiresAt > now) return cached.value;
    const inflight = pending.get(workspace);
    if (inflight) return inflight;
    const startedEpoch = epoch;
    const promise = load(workspace).then((value) => {
      if (epoch === startedEpoch) {
        if (entries.size >= maxEntries && !entries.has(workspace)) {
          const oldest = entries.keys().next().value;
          if (oldest !== undefined) entries.delete(oldest);
        }
        entries.set(workspace, { value, expiresAt: clock() + ttlMs });
      }
      return value;
    }).finally(() => {
      if (pending.get(workspace) === promise) pending.delete(workspace);
    });
    pending.set(workspace, promise);
    return promise;
  }

  return { get, invalidate };
}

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
  // Audience safety (AX2; docs/design/agent-host.md, section 9). None has a published default: they are the design's own.
  {
    key: "authorization.audienceCandidates", version: 1, type: "integer", label: "Sources checked for one shared answer",
    description: "The most sources an agent's answer in a call or a space is checked for against everyone present. Sources beyond it are not used.",
    default: AUDIENCE_DEFAULTS.candidates, minimum: 1, maximum: 200, scopes: ["organization"], effect: "live",
  },
  {
    key: "authorization.audienceSeconds", version: 1, type: "integer", label: "Seconds a shared answer's check is reused",
    description: "How long what was found for the people present in a call or a space is used again while nobody joins or leaves, at most 5 seconds. Who is present is read again for every answer; access taken away is seen at the latest after this time.",
    default: AUDIENCE_DEFAULTS.seconds, minimum: 0, maximum: AUDIENCE_REUSE_SECONDS, scopes: ["organization"], narrows: true, effect: "live",
  },
  {
    key: "authorization.audiencePeople", version: 1, type: "integer", label: "Largest audience checked person by person",
    description: "With more people than this in a call or a space, an agent uses no source there: it cannot be shown that all of them may read it.",
    default: AUDIENCE_DEFAULTS.principals, minimum: 1, maximum: AUDIENCE_DEFAULTS.principals, scopes: ["organization"], narrows: true, effect: "live",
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
  description: "Lists every resource of the caller's organization that one subject was given a role on by name: a person, a service account, a group, a preset target audience, or a functional organization role. For the organization's administrators; it names each resource's type and id with the role, and opens none of them.",
  input: {
    type: "object", required: ["subject"], additionalProperties: false,
    properties: {
      subject: {
        type: "object", required: ["kind", "id"], additionalProperties: false, description: "Who the grants name: a person or a service account as user, a group, an organization.role, or an organization.audience.",
        properties: { kind: { enum: ["user", "group", "organization.role", "organization.audience"] }, id: { type: "string", minLength: 1, description: "The person's, service account's, group's, organization role's, or target audience's id." } },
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
    id: "authorization", version: "0.1.0", platform: PLATFORM_API, essential: true, requires: [ACCESS_REPOSITORY, CONFIGURATION], optional: [CAPABILITIES, TASKS, MEMBERSHIPS, DECISION_RIGHTS_REPOSITORY, GOAL_INITIATION_POLICY_REPOSITORY, { ...ORGANIZATION_ROLES, lookup: "on-use" }, { ...ADMIN_PRIVILEGES, lookup: "on-use" }, { ...CALENDAR_OOO_PORT, lookup: "on-use" }, { ...AWAY_DELEGATE_PORT, lookup: "on-use" }, { ...AGENT_DELEGATIONS, lookup: "on-use" }, TRUSTED_DOMAINS, EVENTS, SERVICE_ACCOUNTS, AGENT_ACCOUNTS, BROWSER_KEYS, AUDIT_LOG, ACCESS_REASONS, SERVER_SKILLS],
    provides: [AUTHORIZATION, AUDIENCES, DECISION_RIGHTS_PORT, GOAL_INITIATION_POLICY_PORT], configuration: translateSettings(settings, { "zh-CN": settingsZhCN }),
    privileges: [
      {
        id: "authorization.grants.read",
        name: "Access grants audit",
        description: "Lists access grants across workspace resources for security and compliance review.",
        acts: ["read"],
        resourceKinds: ["authorization.grant"],
        departmentScopable: false,
      },
      {
        id: "authorization.review.read",
        name: "Cross-app Access Review",
        description: "Inspects and exports cross-app access reviews by person or by group, organization role, department, or admin role.",
        acts: ["read", "export"],
        resourceKinds: ["authorization.review"],
        capabilities: ["admin.role.list"],
        departmentScopable: false,
      },
      {
        id: DECISION_RIGHTS_MANAGE_PRIVILEGE,
        name: "Decision rights matrix",
        description: "Manages unified authorization decision-rights rules and CSV import/export. Department administrators stay within their assigned department scope and cannot enable agent decisions without review.",
        acts: ["read", "set_policy", "delete", "export", "import"],
        resourceKinds: [DECISION_RIGHTS_RESOURCE, GOAL_INITIATION_POLICY_RESOURCE_TYPE],
        capabilities: [...DECISION_RIGHTS_ADMIN_CAPABILITY_IDS, DECISION_GOAL_CAPABILITIES.policySet],
        departmentScopable: true,
      },
    ],
    resourceRoles: [
      { resourceKind: "authorization.grant", label: "Resource access grant", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "authorization.approval", label: "Protected content approval", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "authorization.protection", label: "Protected place rule", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "authorization.review", label: "Cross-app Access Review", roles: [{ role: "viewer", coreRole: "viewer" }] },
      { resourceKind: DECISION_RIGHTS_RESOURCE, label: "Decision rights matrix rule", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: GOAL_INITIATION_POLICY_RESOURCE_TYPE, label: "Decision Goal initiation policy", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
    ],
    events: [protectionEvent, {
      type: "authorization.access.changed", version: 1, description: "Who may do what to a resource changed: a grant was given, changed or removed, or a setting changed.",
      data: { type: "object", required: ["type", "resource"], properties: {
        type: { type: "string" }, resource: { type: "string" }, subject: { type: "object" }, role: { type: "string" }, removed: { type: "boolean" }, setting: { type: "string" }, value: { type: "string" },
        owner: { type: "string", description: "The new owner whose ownership replaces their named grant." },
        byAdministrator: { type: "boolean", description: "Done from Admin by one of the organization's administrators." }, locked: { type: "boolean" },
        parent: { type: "string", description: "For a grant on a part of a resource, such as a protected range (decision 0095): the resource it is inside." },
      } },
    }, {
      type: PART_CHANGED, version: 1,
      description: "A part of a resource was made, its name or line changed, or it was put into its resource's content or taken out of it, such as a protected range of a spreadsheet or a protected section of a document (decision 0095). Who is named on it changes with authorization.access.changed.",
      data: { type: "object", required: ["type", "id", "parent", "change"], properties: {
        type: { type: "string", description: "The kind of part, such as office.part." }, id: { type: "string" },
        parent: { type: "string", description: "The resource it is inside, such as a Drive file's id." },
        kind: { type: "string", description: "What it is in its module's words, such as sheet.range or doc.section." },
        change: { enum: [...partChanges], description: "bound: the resource's content holds it, so it is in effect; unbound: its content does not hold it any more." }, version: { type: "integer" },
      } },
    }, ...decisionRightsEvents, ...goalPolicyEvents],
  },
  start(context, services) {
    // Its skills for agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("authorization", new URL("../skills/", import.meta.url));
    const configuration = services.get(CONFIGURATION);
    const memberships = services.find(MEMBERSHIPS);
    const events = services.find(EVENTS);
    // Present where the deployment has accounts: the accounts module keeps the organization's service accounts.
    const serviceAccounts = services.find(SERVICE_ACCOUNTS);
    // And the accounts of people's agents, which a call names on the person it acts for (decision 0032).
    const agentAccounts = services.find(AGENT_ACCOUNTS);
    // Organization access policy (6 settings) is read on every authorization check; cache per workspace with
    // epoch-guarded invalidation when any authorization setting changes and a short safety TTL for multi-node deployments.
    const policyCache = createPolicyCache<AccessPolicy>(async (workspace) => {
      const place = placesOf(workspace);
      const floors: AccessPolicy["floors"] = {};
      for (const setting of accessSettingKeys) floors[setting] = await configuration.value<Role>(floorKey(setting), place) ?? "viewer";
      const shareWithMembers = await configuration.value<boolean>("authorization.shareWithMembers", place) ?? true;
      return { floors, shareWithMembers };
    });
    configuration.onChange("authorization", async (_scope, at) => {
      policyCache.invalidate(at.organization);
    });
    const policy = (workspace: string) => policyCache.get(workspace);
    const repository = services.get(ACCESS_REPOSITORY);
    const base = createAuthorization({
      repository,
      groupsOf: (workspace, userId) => memberships?.groupsOf(workspace, userId) ?? Promise.resolve([]),
      departmentsOf: (workspace, user) => memberships?.departmentChain?.(workspace, { user }) ?? Promise.resolve([]),
      canGrantGroup: async (workspace, id) => !(await memberships?.groupInfo?.(workspace, id))?.policyOnly,
      isMember: async (workspace, userId) => !memberships || (await memberships.of(userId)).some((entry) => entry.id === workspace),
      roleOf: async (workspace, userId) => memberships ? (await memberships.of(userId)).find((entry) => entry.id === workspace)?.role : "member",
      // A disabled account may still be given a role: it is refused at the door, and the role waits for it.
      isServiceAccount: async (workspace, id) => (await serviceAccounts?.of(id))?.workspace === workspace,
      checkTrustedDomain: async (workspace, userId) => { await services.find(TRUSTED_DOMAINS)?.checkUser(workspace, userId, "share"); },
      policy,
      ...(agentAccounts ? { agentAccount: (workspace: string, id: string) => agentAccounts.of(workspace, id) } : {}),
      changed: async (context, resource, change) => { await events?.publish(context, "authorization.access.changed", { type: resource.type, resource: resource.id, ...change }, { subject: resource.id }); },
      partChanged: async (context, part, change) => {
        await events?.publish(context, PART_CHANGED, { type: part.type, id: part.id, parent: part.parent, kind: part.kind, change, version: part.version }, { subject: part.parent });
      },
    });
    // Protection as a policy extension (EN2, decision 0044): approved browsers, kept by the identity module.
    const protection = protectionOf({ repository, service: base, browsers: services.find(BROWSER_KEYS), audit: services.find(AUDIT_LOG), events });
    const service = protection.extend(base);
    // The directory grants read access to active members of the current organization.
    if (memberships) {
      service.register({
        type: "organization.organization",
        async resolve(workspace, ids, context) {
          if (workspace !== context.workspace || !ids.includes(workspace)) return new Map();
          const member = context.actor.kind === "person" && (await memberships.of(context.actor.id)).some(entry => entry.id === workspace);
          if (!member && context.actor.kind !== "service") return new Map();
          return new Map([[workspace, { owner: workspace, parents: [], boundary: { id: workspace, role: member ? "viewer" : undefined } }]]);
        },
      });
      // Preset target audiences (BP25): backed by organization groups, departments or entire organization (never guests).
      if (memberships.audiencesOf && memberships.audienceExists) {
        service.registerSubjects?.({
          kind: TARGET_AUDIENCE_SUBJECT,
          async of(workspace, user) {
            const ids = await memberships.audiencesOf!(workspace, user);
            return ids.map((id) => ({ id }));
          },
          exists: (workspace, id) => memberships.audienceExists!(workspace, id),
        });
      }
      // Organization departments (BP51 / ADR 0076 / ADR 0117): dynamic subject matching a member's department & ancestor chain.
      if (memberships.departmentChain && memberships.departmentExists) {
        service.registerSubjects?.({
          kind: "organization.department",
          async of(workspace, user) {
            const ids = await memberships.departmentChain!(workspace, { user });
            return ids.map((id) => ({ id }));
          },
          exists: (workspace, id) => memberships.departmentExists!(workspace, id),
        });
      }
    }
    // Functional organization roles (BP57 Step B; ROL-BP-005, ROL-BP-007): dynamic subject resolving current active holders.
    service.registerSubjects?.({
      kind: ORGANIZATION_ROLE_SUBJECT,
      async of(workspace, user) {
        const port = services.find(ORGANIZATION_ROLES);
        if (!port) return [];
        const ids = await port.rolesHeldBy(workspace, user);
        return ids.map((id) => ({ id }));
      },
      async exists(workspace, id) {
        const port = services.find(ORGANIZATION_ROLES);
        return port ? port.roleExists(workspace, id) : false;
      },
    });
    // Why someone can or cannot (ENT-045): the protection above a file and the person's approved browsers.
    services.find(ACCESS_REASONS)?.register({ reasons: (workspace, user, resource) => protection.reasons(workspace, user, resource) });
    services.provide(AUTHORIZATION, service);
    // Audience safety (AX2): who is present in a shared place and what all of them may read. The modules that own
    // places and sources register with it; it checks as each person present, through this service or their reader.
    const setting = async (workspace: string, key: string, fallback: number) => await configuration.value<number>(key, placesOf(workspace)) ?? fallback;
    let audienceKey: Buffer | undefined;
    const audiences = createAudiences({
      authorization: { resolves: base.resolves, placementsOf: base.placementsOf, readableAmong: base.readableAmong, protectedAmong: service.protectedAmong },
      // The revision is keyed with a key of its own, derived once from the deployment's secret: the same on every
      // machine that shares WORKSPACE_SECRET_KEY, no confirmation of a guess at who is present, and no use of the
      // sealing key itself.
      key: () => audienceKey ??= Buffer.from(hkdfSync("sha256", secretKey(context.config.secretKey, join(context.config.data, "secret.key")), Buffer.alloc(0), "workspace.audience", 32)),
      ...(events ? { listen: (listener: Parameters<typeof events.listen>[0]) => events.listen(listener, audienceChanges) } : {}),
      ...(events?.missed ? { missed: (listener: (since: number) => void) => events.missed!(listener) } : {}),
      ...(memberships?.roles ? { roles: (workspace: string, users: string[]) => memberships.roles!(workspace, users) } : {}),
      limits: async (workspace) => ({
        candidates: await setting(workspace, "authorization.audienceCandidates", AUDIENCE_DEFAULTS.candidates),
        seconds: await setting(workspace, "authorization.audienceSeconds", AUDIENCE_DEFAULTS.seconds),
        principals: Math.min(AUDIENCE_DEFAULTS.principals, await setting(workspace, "authorization.audiencePeople", AUDIENCE_DEFAULTS.principals)),
      }),
    });
    services.provide(AUDIENCES, audiences);
    const registry = services.find(CAPABILITIES);
    const tasks = services.find(TASKS);
    if (tasks) {
      service.register(taskResourceResolver(tasks));
      if (registry) tasks.registerAgentCheck(registry.recheckTask);
    }
    registry?.registerAgentResources({
      covers: service.grantCovers!, targets: initialAgentTargets,
      // Whom a call reaches against the audience an item is limited to: Calendar's guests, Mail's recipients (audience.ts).
      audience: (capability, input, workspace, audience) => withinAudience(capability, input, audience,
        memberships?.roles && (ids => memberships.roles!(workspace, ids)),
        memberships?.membersByAddress && (addresses => memberships.membersByAddress!(workspace, addresses))),
    });
    const review = createAccessReview({
      engine: base,
      protectedAmong: service.protectedAmong!,
      repository,
      memberships,
      orgRoles: () => services.find(ORGANIZATION_ROLES),
      adminPrivileges: () => services.find(ADMIN_PRIVILEGES),
      manifests: context.modules ?? [],
      partKinds: () => base.partTypes(),
      now: context.now,
    });
    const decisionRights = createDecisionRightsService({
      repository: services.find(DECISION_RIGHTS_REPOSITORY) ?? memoryDecisionRightsRepository(),
      memberships,
      orgRoles: () => services.find(ORGANIZATION_ROLES),
      adminPrivileges: () => services.find(ADMIN_PRIVILEGES),
      calendarOoo: () => services.find(CALENDAR_OOO_PORT),
      awayDelegate: () => services.find(AWAY_DELEGATE_PORT),
      agentDelegations: () => services.find(AGENT_DELEGATIONS),
      events,
      audit: services.find(AUDIT_LOG),
      now: context.now,
    });
    services.provide(DECISION_RIGHTS_PORT, decisionRights.port);
    const goalPolicy = createGoalInitiationPolicyService({
      repository: services.find(GOAL_INITIATION_POLICY_REPOSITORY) ?? memoryGoalInitiationPolicyRepository(),
      memberships,
      adminPrivileges: () => services.find(ADMIN_PRIVILEGES),
      events,
      now: context.now,
    });
    services.provide(GOAL_INITIATION_POLICY_PORT, goalPolicy.port);
    if (context.app) registerDecisionRightsRoutes(context, () => services.find(CAPABILITIES));
    const capabilities: Capability[] = [{
      definition: grantList,
      run: (async (input: { subject: Subject }, context) => ({ grants: await service.grantedTo!(context, input.subject) })) as Capability["run"],
    }, ...protection.capabilities, ...review.capabilities, ...decisionRightsCapabilities(decisionRights), ...goalPolicy.capabilities];
    return { capabilities, close: () => audiences.close() };
  },
};
