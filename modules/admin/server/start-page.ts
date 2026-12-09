import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { administers } from "@open-workspace/core/organization";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ModuleManifest } from "@open-workspace/server-core/module";

/*
 * Configurable workspace start page (HP1; HOME-001 to HOME-004, acceptance scenarios 33–37):
 * - Organization default (`workspace.startPage`, organization scope)
 * - Ordered per-group overrides (`workspace.startPage`, group scope + `config.exception.order`)
 * - Personal start page preference (`workspace.startPage`, user scope) gated by `workspace.startPage.personal`
 * - Upgrade-safe fallback: when no explicit organization start page is configured and a company home is designated
 *   and published with `sites.home.landing` on, people in its audience continue landing on `#/company`; otherwise
 *   everyone defaults to Drive (`#/`).
 */

export const START_PAGE_SETTING = "workspace.startPage";
export const START_PAGE_PERSONAL_SETTING = "workspace.startPage.personal";

const TARGET_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const FALLBACK_CANDIDATES = ["drive", "chat", "mail", "calendar", "tasks", "meet", "sites", "company"] as const;

export interface StartPageGroupOverride {
  groupId: string;
  groupName: string;
  target: string;
  order: number;
}

export interface StartPageView {
  startPage: string;
  address: string;
  reason: string;
  organizationDefault: string;
  personalAllowed: boolean;
  personalChoice: string | null;
  companyHomeAvailable: boolean;
  groupOverrides?: StartPageGroupOverride[];
}

export const startPagePolicyChanged: EventDefinition = {
  type: "admin.startpage.policy.changed",
  version: 1,
  resource: "workspace.setting",
  description: "An administrator changed the organization's workspace start page policy, a group override, the group override order, or the personal start page setting.",
  data: {
    type: "object",
    required: ["scope"],
    additionalProperties: false,
    properties: {
      scope: { enum: ["organization", "group"], description: "Whether the change applied to the organization policy or a group override." },
      groupId: { type: "string", description: "The group id when scope is group." },
      target: { type: ["string", "null"], description: "The configured start page target id, or null when cleared." },
      personalAllowed: { type: "boolean", description: "Whether members may choose a personal start page, when updated." },
      groupOrder: { type: "array", items: { type: "string" }, description: "Updated group override precedence order, when changed." },
    },
  },
};

const groupOverrideSchema: JsonSchema = {
  type: "object",
  required: ["groupId", "groupName", "target", "order"],
  additionalProperties: false,
  properties: {
    groupId: { type: "string", description: "The organization group id." },
    groupName: { type: "string", description: "The display name of the group." },
    target: { type: "string", description: "The start page app id configured for this group." },
    order: { type: "integer", minimum: 0, description: "0-based precedence position; earlier groups win when a member belongs to multiple groups." },
  },
};

const startPageViewSchema: JsonSchema = {
  type: "object",
  required: ["startPage", "address", "reason", "organizationDefault", "personalAllowed", "personalChoice", "companyHomeAvailable"],
  additionalProperties: false,
  properties: {
    startPage: { type: "string", description: "Effective start page app id for the caller (such as drive, chat, mail, calendar, tasks, meet, sites, or company)." },
    address: { type: "string", description: "Hash route address in the workspace client (such as #/, #/chat, #/calendar/tasks, or #/company)." },
    reason: { type: "string", description: "Why this start page was chosen: personal, group <name>, organization, or fallback: <reason>." },
    organizationDefault: { type: "string", description: "Explicit organization start page setting, or empty string when using the default." },
    personalAllowed: { type: "boolean", description: "Whether workspace.startPage.personal allows members to choose their own start page." },
    personalChoice: { type: ["string", "null"], description: "The caller's saved personal start page choice, or null if inheriting." },
    companyHomeAvailable: { type: "boolean", description: "Whether the organization's Company home is designated, published, and selectable." },
    groupOverrides: { type: "array", items: groupOverrideSchema, description: "Ordered per-group start page overrides (included for administrators)." },
  },
};

const base = {
  version: 1,
  module: "workspace",
  channels: ["http", "mcp", "cli", "automation"],
  execution: "inline",
  openWorld: false,
} as const;

const definitions = {
  get: {
    ...base,
    id: "workspace.startpage.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "workspace.setting" }],
    description: "Resolves the caller's effective workspace start page and client route according to personal preference, ordered group overrides, organization default, Company home landing, and enabled-service fallbacks. Answers with the chosen startPage id, hash address, reason, policy flags, and (for administrators) ordered group overrides.",
    input: { type: "object", properties: {}, additionalProperties: false },
    output: startPageViewSchema,
  },
  set: {
    ...base,
    id: "workspace.startpage.set",
    kind: "command",
    effect: "write",
    idempotent: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "change", resource: "workspace.setting" }],
    description: "Updates the workspace start page at organization, group, or personal scope. Organization and group scopes require administrator privileges, emit admin.startpage.policy.changed, and are audited. Personal scope is available to any signed-in member when workspace.startPage.personal is enabled and refused otherwise; passing target null clears the personal or group choice.",
    input: {
      type: "object",
      required: ["scope"],
      additionalProperties: false,
      properties: {
        scope: { enum: ["organization", "group", "personal"], description: "Which layer to update: organization, group, or personal." },
        target: { type: ["string", "null"], description: "Start page app id (such as drive, chat, mail, calendar, tasks, meet, sites, or company), or null to clear/inherit." },
        groupId: { type: "string", minLength: 1, maxLength: 128, description: "Target organization group id when scope is group." },
        order: { type: "integer", minimum: 0, description: "Optional 0-based precedence position for this group override when scope is group." },
        groupOrder: { type: "array", items: { type: "string", minLength: 1 }, description: "Optional full ordered list of group ids defining group override precedence when scope is organization." },
        personalAllowed: { type: "boolean", description: "Optional toggle for workspace.startPage.personal when scope is organization." },
      },
    },
    output: startPageViewSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

export interface StartPageOptions {
  configuration: ConfigurationService;
  memberships?: Memberships;
  adminPrivileges?: AdminPrivilegeService;
  events?: Events;
  capabilities?: () => CapabilityRegistry | undefined;
  modules?: readonly ModuleManifest[];
}

interface CompanyHomeCheck {
  open: boolean;
  published: boolean;
  landing: boolean;
}

interface CompanyHomeSettingsSummary {
  available?: boolean;
  release?: unknown;
}

function addressOf(target: string): string {
  if (target === "drive") return "#/";
  if (target === "tasks") return "#/calendar/tasks";
  if (target === "company") return "#/company";
  return `#/${target}`;
}

function requiredModulesFor(target: string): string[] {
  if (target === "drive") return ["files"];
  if (target === "tasks") return ["calendar", "todos"];
  if (target === "company") return ["sites"];
  return [target];
}

export function startPageCapabilities(options: StartPageOptions): Capability[] {
  const { configuration, memberships, adminPrivileges, events, capabilities } = options;
  const loadedModules = new Set<string>(
    (options.modules ?? [])
      .filter((manifest) => manifest.state !== "planned")
      .map((manifest) => manifest.id),
  );
  const essentialModules = new Set<string>(
    (options.modules ?? [])
      .filter((manifest) => manifest.essential)
      .map((manifest) => manifest.id),
  );

  function isKnownTarget(target: string): boolean {
    if (!TARGET_PATTERN.test(target)) return false;
    if (loadedModules.size === 0) {
      return (FALLBACK_CANDIDATES as readonly string[]).includes(target);
    }
    if (target === "drive") return loadedModules.has("files") || loadedModules.has("drive");
    if (target === "company") return loadedModules.has("sites");
    if (target === "tasks") return loadedModules.has("calendar") && loadedModules.has("todos");
    return loadedModules.has(target);
  }

  async function isAdmin(context: ExecutionContext): Promise<boolean> {
    if (context.scopes.includes("admin") || administers(context.role)) return true;
    if (!adminPrivileges) return false;
    const standing = await adminPrivileges.myStanding(context).catch(() => undefined);
    return Boolean(standing?.isUnrestrictedAdmin || standing?.orgWidePrivileges.includes("admin.settings.manage"));
  }

  async function callerServicesOff(context: ExecutionContext, callerGroups: readonly string[]): Promise<Set<string>> {
    const off = new Set<string>();
    const orgOff = await configuration.value<string[]>("workspace.servicesOff", { organization: context.workspace }).catch(() => undefined);
    for (const id of orgOff ?? []) off.add(id);
    const userOff = await configuration.value<string[]>("workspace.servicesOff", { organization: context.workspace, user: context.actor.id }).catch(() => undefined);
    for (const id of userOff ?? []) off.add(id);
    for (const groupId of callerGroups) {
      const stored = await configuration.stored("workspace.servicesOff", "group", { organization: context.workspace, group: groupId }).catch(() => undefined);
      if (Array.isArray(stored?.value)) {
        for (const id of stored.value) if (typeof id === "string") off.add(id);
      }
    }
    for (const essential of essentialModules) off.delete(essential);
    return off;
  }

  async function checkCompanyHome(context: ExecutionContext, orgOff: ReadonlySet<string>): Promise<CompanyHomeCheck | undefined> {
    if (loadedModules.size > 0 && !loadedModules.has("sites")) return undefined;
    if (orgOff.has("sites")) return undefined;
    const registry = capabilities?.();
    if (!registry) return undefined;
    const { idempotencyKey: _key, ...inner } = context;
    try {
      return (await registry.execute("sites.home.check", {}, inner)) as CompanyHomeCheck;
    } catch {
      return undefined;
    }
  }

  async function checkCompanyHomeAdmin(context: ExecutionContext, orgOff: ReadonlySet<string>): Promise<boolean> {
    if (loadedModules.size > 0 && !loadedModules.has("sites")) return false;
    if (orgOff.has("sites")) return false;
    const registry = capabilities?.();
    if (!registry) return false;
    const { idempotencyKey: _key, ...inner } = context;
    try {
      const settings = (await registry.execute("sites.home.settings.get", {}, inner)) as CompanyHomeSettingsSummary;
      return Boolean(settings?.available && settings?.release);
    } catch {
      return false;
    }
  }

  async function loadGroupOverrides(workspace: string, extraGroupIds: readonly string[]): Promise<StartPageGroupOverride[]> {
    const order = await configuration.exceptionOrder(workspace, START_PAGE_SETTING).catch(() => ({ key: START_PAGE_SETTING, groupIds: [] as string[], version: 0 }));
    const reviewGroups = memberships?.listGroupsForReview ? await memberships.listGroupsForReview(workspace).catch(() => []) : [];
    const nameById = new Map<string, string>(reviewGroups.map((group) => [group.id, group.name]));

    const candidateIds: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (id: string) => {
      if (!seen.has(id)) {
        seen.add(id);
        candidateIds.push(id);
      }
    };
    for (const id of order.groupIds) addCandidate(id);
    const remaining = [...new Set([...reviewGroups.map((group) => group.id), ...extraGroupIds])].sort((a, b) => a.localeCompare(b));
    for (const id of remaining) addCandidate(id);

    const missingNames = candidateIds.filter((id) => !nameById.has(id));
    if (missingNames.length > 0 && memberships?.groupNames) {
      const resolved = await memberships.groupNames(workspace, missingNames).catch(() => new Map<string, string>());
      for (const [id, name] of resolved) nameById.set(id, name);
    }

    const overrides: StartPageGroupOverride[] = [];
    for (const groupId of candidateIds) {
      const stored = await configuration.stored(START_PAGE_SETTING, "group", { organization: workspace, group: groupId }).catch(() => undefined);
      const target = typeof stored?.value === "string" ? stored.value.trim() : "";
      if (!target) continue;
      overrides.push({
        groupId,
        groupName: nameById.get(groupId) ?? groupId,
        target,
        order: overrides.length,
      });
    }
    return overrides;
  }

  function canOpenTarget(target: string, off: ReadonlySet<string>, companyHome: CompanyHomeCheck | undefined): { ok: true } | { ok: false; why: string } {
    if (!isKnownTarget(target)) return { ok: false, why: `${target} is not installed` };
    const needed = requiredModulesFor(target);
    for (const mod of needed) {
      if (off.has(mod) || (target === "drive" && off.has("drive"))) {
        return { ok: false, why: `${target} is turned off` };
      }
    }
    if (target === "company") {
      if (!companyHome?.open || !companyHome?.published) {
        return { ok: false, why: "company home is not available" };
      }
    }
    return { ok: true };
  }

  async function resolveForCaller(context: ExecutionContext): Promise<StartPageView> {
    const admin = await isAdmin(context);
    const callerGroups = memberships ? await memberships.groupsOf(context.workspace, context.actor.id).catch(() => []) : [];
    const callerGroupSet = new Set(callerGroups);
    const off = await callerServicesOff(context, callerGroups);
    const companyHome = await checkCompanyHome(context, off);
    const companyHomeForCaller = Boolean(companyHome?.open && companyHome?.published);
    const companyHomeAvailable = companyHomeForCaller || (admin && await checkCompanyHomeAdmin(context, off));

    const personalAllowed = (await configuration.value<boolean>(START_PAGE_PERSONAL_SETTING, { organization: context.workspace })) ?? true;
    const orgStored = await configuration.stored(START_PAGE_SETTING, "organization", { organization: context.workspace });
    const organizationDefault = typeof orgStored.value === "string" ? orgStored.value.trim() : "";
    const personalStored = await configuration.stored(START_PAGE_SETTING, "user", { organization: context.workspace, user: context.actor.id });
    const personalChoice = typeof personalStored.value === "string" && personalStored.value.trim() ? personalStored.value.trim() : null;

    const overrides = await loadGroupOverrides(context.workspace, callerGroups);

    const build = (startPage: string, reason: string): StartPageView => ({
      startPage,
      address: addressOf(startPage),
      reason,
      organizationDefault,
      personalAllowed,
      personalChoice,
      companyHomeAvailable,
      ...(admin ? { groupOverrides: overrides } : {}),
    });

    let fallbackFrom: string | undefined;

    // 1. Personal choice when allowed by organization policy.
    if (personalAllowed && personalChoice) {
      const check = canOpenTarget(personalChoice, off, companyHome);
      if (check.ok) return build(personalChoice, "personal");
      fallbackFrom ??= check.why;
    }

    // 2. First matching group override in administrator-defined precedence order.
    for (const override of overrides) {
      if (!callerGroupSet.has(override.groupId)) continue;
      const check = canOpenTarget(override.target, off, companyHome);
      if (check.ok) {
        return build(override.target, fallbackFrom ? `fallback: ${fallbackFrom}` : `group ${override.groupName}`);
      }
      fallbackFrom ??= check.why;
    }

    // 3. Organization default (or Company home when designated, published, and sites.home.landing is on with no explicit org override).
    if (organizationDefault) {
      const check = canOpenTarget(organizationDefault, off, companyHome);
      if (check.ok) {
        return build(organizationDefault, fallbackFrom ? `fallback: ${fallbackFrom}` : "organization");
      }
      fallbackFrom ??= check.why;
    } else if (companyHome?.open && companyHome?.published && companyHome?.landing) {
      return build("company", fallbackFrom ? `fallback: ${fallbackFrom}` : "organization");
    }

    // 4. Drive if enabled.
    const driveCheck = canOpenTarget("drive", off, companyHome);
    if (driveCheck.ok) {
      return build("drive", fallbackFrom ? `fallback: ${fallbackFrom}` : "organization");
    }
    fallbackFrom ??= driveCheck.why;

    // 5. First enabled start-page app the caller can open.
    for (const candidate of FALLBACK_CANDIDATES) {
      if (candidate === "drive") continue;
      const check = canOpenTarget(candidate, off, companyHome);
      if (check.ok) return build(candidate, `fallback: ${fallbackFrom}`);
    }

    return build("drive", `fallback: ${fallbackFrom ?? "no start page available"}`);
  }

  return [
    {
      definition: definitions.get,
      run: async (_input, context) => resolveForCaller(context),
    },
    {
      definition: definitions.set,
      run: async (rawInput, context) => {
        const input = rawInput as {
          scope: "organization" | "group" | "personal";
          target?: string | null;
          groupId?: string;
          order?: number;
          groupOrder?: string[];
          personalAllowed?: boolean;
        };
        const normalizedTarget = input.target === undefined ? undefined : input.target === null ? null : input.target.trim();
        const targetValue = normalizedTarget === "" ? null : normalizedTarget;

        if (input.scope === "personal") {
          const personalAllowed = (await configuration.value<boolean>(START_PAGE_PERSONAL_SETTING, { organization: context.workspace })) ?? true;
          if (!personalAllowed) {
            throw new WorkspaceError("forbidden", "Your organization does not allow members to choose their own start page.");
          }
          if (targetValue === undefined) {
            throw new WorkspaceError("invalid_input", "Specify target (an app id, or null to use your organization's start page).");
          }
          if (targetValue !== null) {
            const callerGroups = memberships ? await memberships.groupsOf(context.workspace, context.actor.id).catch(() => []) : [];
            const off = await callerServicesOff(context, callerGroups);
            const companyHome = await checkCompanyHome(context, off);
            const check = canOpenTarget(targetValue, off, companyHome);
            if (!check.ok) {
              throw new WorkspaceError("invalid_input", `Cannot set personal start page to ${targetValue}: ${check.why}.`);
            }
          }
          const at = { organization: context.workspace, user: context.actor.id };
          const current = await configuration.stored(START_PAGE_SETTING, "user", at);
          await configuration.change(START_PAGE_SETTING, "user", at, {
            value: targetValue === null ? undefined : targetValue,
            expectedVersion: current.version,
            actor: context.actor.id,
          }, context);
          noteAudit(context, { service: "workspace", resource: { workspace: context.workspace, type: "workspace.setting", id: START_PAGE_SETTING } });
          return resolveForCaller(context);
        }

        // Organization and group scopes require administrator privileges.
        if (!(await isAdmin(context))) {
          throw new WorkspaceError("forbidden", "Only the organization's administrators can change organization or group start page policies.", {
            detail: { resolution: "ask_admin" },
          });
        }

        if (input.scope === "organization") {
          if (targetValue !== undefined && targetValue !== null) {
            if (!isKnownTarget(targetValue)) {
              throw new WorkspaceError("invalid_input", `${targetValue} is not an available start page in this workspace.`);
            }
            if (targetValue === "company") {
              const orgOff = new Set(await configuration.value<string[]>("workspace.servicesOff", { organization: context.workspace }).catch(() => []) ?? []);
              const companyCheck = await checkCompanyHome(context, orgOff);
              const available = Boolean(companyCheck?.open && companyCheck?.published) || await checkCompanyHomeAdmin(context, orgOff);
              if (!available) {
                throw new WorkspaceError("invalid_input", "Company home must be designated and published before setting it as the start page.");
              }
            }
          }

          const at = { organization: context.workspace };
          if (targetValue !== undefined) {
            const current = await configuration.stored(START_PAGE_SETTING, "organization", at);
            await configuration.change(START_PAGE_SETTING, "organization", at, {
              value: targetValue === null ? undefined : targetValue,
              expectedVersion: current.version,
              actor: context.actor.id,
            }, context);
          }
          if (input.personalAllowed !== undefined) {
            const current = await configuration.stored(START_PAGE_PERSONAL_SETTING, "organization", at);
            await configuration.change(START_PAGE_PERSONAL_SETTING, "organization", at, {
              value: input.personalAllowed,
              expectedVersion: current.version,
              actor: context.actor.id,
            }, context);
          }
          if (input.groupOrder !== undefined) {
            const currentOrder = await configuration.exceptionOrder(context.workspace, START_PAGE_SETTING);
            await configuration.setExceptionOrder(context.workspace, START_PAGE_SETTING, {
              groupIds: [...new Set(input.groupOrder)],
              expectedVersion: currentOrder.version,
              actor: context.actor.id,
            });
          }

          const eventData: Record<string, unknown> = {
            scope: "organization",
            ...(targetValue !== undefined ? { target: targetValue } : {}),
            ...(input.personalAllowed !== undefined ? { personalAllowed: input.personalAllowed } : {}),
            ...(input.groupOrder !== undefined ? { groupOrder: [...new Set(input.groupOrder)] } : {}),
          };
          await events?.publish(context, startPagePolicyChanged.type, eventData, { subject: START_PAGE_SETTING });
          noteAudit(context, { service: "workspace", resource: { workspace: context.workspace, type: "workspace.setting", id: START_PAGE_SETTING } });
          return resolveForCaller(context);
        }

        // Group override scope.
        const groupId = input.groupId?.trim();
        if (!groupId) {
          throw new WorkspaceError("invalid_input", "groupId is required when scope is group.");
        }
        if (memberships?.groupExists && !(await memberships.groupExists(context.workspace, groupId))) {
          throw new WorkspaceError("not_found", `No group ${groupId} exists in this organization.`);
        }
        if (targetValue === undefined) {
          throw new WorkspaceError("invalid_input", "Specify target (an app id, or null to remove this group's override).");
        }
        if (targetValue !== null) {
          if (!isKnownTarget(targetValue)) {
            throw new WorkspaceError("invalid_input", `${targetValue} is not an available start page in this workspace.`);
          }
          if (targetValue === "company") {
            const orgOff = new Set(await configuration.value<string[]>("workspace.servicesOff", { organization: context.workspace }).catch(() => []) ?? []);
            const companyCheck = await checkCompanyHome(context, orgOff);
            const available = Boolean(companyCheck?.open && companyCheck?.published) || await checkCompanyHomeAdmin(context, orgOff);
            if (!available) {
              throw new WorkspaceError("invalid_input", "Company home must be designated and published before setting it as a group start page.");
            }
          }
        }

        const at = { organization: context.workspace, group: groupId };
        const current = await configuration.stored(START_PAGE_SETTING, "group", at);
        await configuration.change(START_PAGE_SETTING, "group", at, {
          value: targetValue === null ? undefined : targetValue,
          expectedVersion: current.version,
          actor: context.actor.id,
        }, context);

        const currentOrder = await configuration.exceptionOrder(context.workspace, START_PAGE_SETTING);
        let nextOrder = currentOrder.groupIds.filter((id) => id !== groupId);
        if (targetValue !== null) {
          if (input.order !== undefined) {
            const idx = Math.max(0, Math.min(input.order, nextOrder.length));
            nextOrder.splice(idx, 0, groupId);
          } else {
            const existingIdx = currentOrder.groupIds.indexOf(groupId);
            if (existingIdx >= 0) nextOrder.splice(Math.min(existingIdx, nextOrder.length), 0, groupId);
            else nextOrder.push(groupId);
          }
        }
        const orderChanged = nextOrder.length !== currentOrder.groupIds.length || nextOrder.some((id, idx) => currentOrder.groupIds[idx] !== id);
        if (orderChanged) {
          await configuration.setExceptionOrder(context.workspace, START_PAGE_SETTING, {
            groupIds: nextOrder,
            expectedVersion: currentOrder.version,
            actor: context.actor.id,
          });
        }

        const eventData: Record<string, unknown> = {
          scope: "group",
          groupId,
          target: targetValue,
          ...(orderChanged ? { groupOrder: nextOrder } : {}),
        };
        await events?.publish(context, startPagePolicyChanged.type, eventData, { subject: groupId });
        noteAudit(context, { service: "workspace", resource: { workspace: context.workspace, type: "workspace.setting", id: `${START_PAGE_SETTING}:${groupId}` } });
        return resolveForCaller(context);
      },
    },
  ];
}
