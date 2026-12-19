import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolveTxt } from "node:dns/promises";
import type { User } from "@open-workspace/core/api";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { translateSettings } from "@open-workspace/core/configuration";
import { DEFAULT_WORKSPACE, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  administers, createInvitationInput, DOMAIN, domainOf, enterInvitation, groupMembersVisibilities, invitationArrival, invitationEntered, memberWelcome, membershipStates, joinPolicies, verificationRecord, workspaceRoles,
  type CreateInvitationInput, type GroupMembersVisibility, type Invitation, type InvitationDestination, type JoinPolicy, type MembershipState, type PendingInvitation, type WorkspaceRole, type WorkspaceSummary,
} from "@open-workspace/core/organization";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { DEPARTMENT_CHAT_SPACES, type DepartmentChatSpaces } from "@open-workspace/server-core/chat-posts";
import { ADDRESS_BOOK_DIRECTORY } from "@open-workspace/server-core/address-book";
import { ADMIN_PRIVILEGES, isUnrestrictedOrgAdmin, originalWorkspaceRole, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { AUDIT_LOG, noteAudit } from "@open-workspace/server-core/audit";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CONFIGURATION, type ConfigurationService } from "@open-workspace/server-core/config/service";
import settingsZhCN from "./settings.zh-CN.ts";
import { invitationDestinations, partnerAccess } from "./destinations.ts";
import { SKILLS } from "@open-workspace/server-core/skills";
import { memberIntroduction, welcomeSettings } from "./welcome.ts";
import { DIRECTORY, type AgentSource, type SharedPlaces } from "@open-workspace/server-core/directory";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { ACCOUNT_ADDRESSES, MEMBERSHIPS, type AccountAddresses, type MemberDuties, type Memberships } from "@open-workspace/server-core/memberships";
import { LOCAL_MAILBOXES, OUTBOUND_MAIL, type OutboundMail } from "@open-workspace/server-core/outbound-mail";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { SETUP } from "@open-workspace/server-core/setup";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { directoryCapabilities, groupSight, visibleDirectoryGroups } from "./people.ts";
import { trustedDomainEvents } from "@open-workspace/core/trusted-domains";
import { ancestorIdsOf, departmentEvents, formatDepartmentPath } from "@open-workspace/core/departments";
import { directoryAdminEvents, seatEvents } from "@open-workspace/core/directory-admin";
import { dynamicGroupEvents } from "@open-workspace/core/dynamic-groups";
import { memberCsvImportedEvent } from "@open-workspace/core/csv-import";
import { groupBusinessEvents, groupRoles } from "@open-workspace/core/groups";
import { orgRoleEvents } from "@open-workspace/core/org-roles";
import { ORGANIZATION_PRIVACY_RESOURCE, privacyEvents } from "@open-workspace/core/privacy";
import { starterPackEvents } from "@open-workspace/core/starter-packs";
import { ORGANIZATION_ROLES } from "@open-workspace/server-core/org-roles";
import { MINIMUM_GROUP_SIZE } from "@open-workspace/server-core/privacy";
import { ACCOUNT_PROVISIONING, SCIM_DIRECTORY } from "@open-workspace/server-core/scim";
import { POSTURE_SIGNALS } from "@open-workspace/server-core/security-posture";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { RETENTION_PORT } from "@open-workspace/server-core/retention";
import { TRUSTED_DOMAINS, type TrustedDomains } from "@open-workspace/server-core/trusted-domains";
import { DATA_EXPORTERS } from "@open-workspace/server-core/data-export";
import { createAddressBookDirectory } from "./address-book.ts";
import {
  activeAdminScopesFor, assertCanModifyRoleAssignedGroup, createAdminScopes, departmentAdminScopes, groupTreeAdminRoleIneligibility,
  groupTreeAllowsSelfJoin, isOrgAdmin, matchDepartmentAdmin, matchMemberAdmin, requireOrgOrMemberAdmin,
  scopedMemberIdsFor, targetCoversDepartment, transitiveAdminAssignmentsForGroup,
} from "./admin-scopes.ts";
import { memberCsvImportCapabilities } from "./csv-import.ts";
import { createDepartments, departmentSettings, syncDepartmentGroups, syncLinkedChatSpaces, visibleDepartmentIdsFor } from "./departments.ts";
import { createDepartedMembers, departedEvents, departedSettings } from "./departed.ts";
import { createDirectoryAdmin, directoryAdminSettings } from "./directory-admin.ts";
import {
  assertNoGroupNestingDynamicCycle, createDynamicGroups, dynamicGroupReferencedAttributes,
  findSelfJoinGroupInSubtree, isGroupReferencedByDynamicRule, syncDynamicGroups, transitiveGroupIdsAffectingLocks,
} from "./dynamic-groups.ts";
import { requireGroupHandover, responsibilitiesOf, retireGroupRoles } from "./responsibilities.ts";
import { createGroupsBusiness, groupBusinessSettings, targetAudiencesForUser } from "./groups-business.ts";
import { createOrganizationRoles } from "./org-roles.ts";
import { createPrivacySettings, privacySettings } from "./privacy.ts";
import { createScimDirectory } from "./scim-directory.ts";
import { consumesSeat, createSeatManagement, seatSettings, type SeatManagement } from "./seats.ts";
import { createStarterPacks, starterPackStep } from "./starter-packs.ts";
import { createTrustedDomains, trustedDomainSettings } from "./trusted-domains.ts";
import { ORGANIZATION_REPOSITORY, type AcceptedDestination, type InvitationFor, type OrganizationRepository } from "./repository.ts";

/*
 * Organizations and who belongs to them (W4; ID-01, ID-02, ID-03, ID-06, AUTH-01). An account is a person; a
 * membership is their standing in one organization, with a role and a state of its own there, so suspending
 * someone in one organization leaves them as they are in the others (AT-04). Signing in says who someone is, and
 * whether they belong is looked up here afterwards (ID-03, AT-03): by an invitation to their verified address, a
 * verified domain the organization holds and lets in, or an organization open to everyone the deployment lets sign
 * in. An address alone, unverified, admits nobody (ID-02).
 *
 * The deployment's administrators make organizations; an organization's owners and administrators keep its members,
 * invitations, domains and groups. Owners alone make or unmake owners, and an organization always keeps one.
 */

const INVITATION_LIFE = 30 * 24 * 60 * 60 * 1000;
/** An invitation link's token is kept as its SHA-256, as the identity module looks it up. */
const linkHash = (token: string) => createHash("sha256").update(token).digest("hex");
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Nothing here reaches beyond the workspace, but verifying a domain, which asks DNS.
const base = { version: 1, module: "organization", execution: "inline", openWorld: false } as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true } as const;
const command = { ...base, kind: "command", effect: "write" } as const;
// Administration goes over HTTP to Admin only, never to MCP clients (ADM-06). The directory is offered to programs.
// Administration: over HTTP to the page, and to apps over MCP only where the organization opened it (ADM-06).
const admin = { channels: ["http", "cli"], leftOut: administrationLeftOut, requires: { scopes: ["read"] }, administrative: true } as const;
const directory = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] } } as const;

const role: JsonSchema = { enum: [...workspaceRoles] };
const organizationSchema: JsonSchema = {
  type: "object", required: ["id", "name", "joinPolicy", "createdAt"],
  properties: {
    id: { type: "string" }, name: { type: "string" }, joinPolicy: { enum: [...joinPolicies] }, createdAt: { type: "number" }, members: { type: "number" }, role,
    headIds: { type: "array", items: { type: "string" }, description: "Business heads in approval order. Available to unrestricted organization administrators." },
    groupMembers: { enum: [...groupMembersVisibilities], description: "Who sees a group's members: everyone in the organization, or only the people in the group. Its administrators always do." },
  },
};
const memberSchema: JsonSchema = {
  type: "object", required: ["userId", "name", "role", "state", "source", "joinedAt"],
  properties: {
    userId: { type: "string" }, name: { type: "string" }, email: { type: "string" }, picture: { type: "string" },
    responsibilities: {
      type: "object", required: ["organizationHead", "departments", "groups"],
      properties: {
        organizationHead: { type: "boolean" },
        adminAssignments: { type: "array", items: { type: "string" } },
        assets: { type: "array", items: { type: "object", required: ["type", "id", "name", "role"], properties: {
          type: { type: "string" }, id: { type: "string" }, name: { type: "string" }, role: { enum: ["responsible", "maintainer"] },
        } } },
        departments: { type: "array", items: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } } },
        groups: { type: "array", items: { type: "object", required: ["id", "name", "role", "lastOwner"], properties: {
          id: { type: "string" }, name: { type: "string" }, role: { enum: ["owner", "manager"] }, lastOwner: { type: "boolean" },
        } } },
      },
    },
    reading: { type: "string", description: "How the name is read: pinyin, kana or a romanization." }, role,
    state: { enum: [...membershipStates] }, source: { type: "string" }, joinedAt: { type: "number" },
    departedAt: { type: "number", description: "When the member was marked as departed." },
    departedBy: { type: "string", description: "Who marked the member as departed." },
    erasedAt: { type: "number", description: "When the departed member's personal snapshot was erased." },
    erased: { type: "boolean", description: "True when the departed member's personal data has been erased." },
    title: { type: "string", description: "Job title on the member's organization profile." },
    managerId: { type: "string", description: "User id of the member's manager in this organization." },
    employeeId: { type: "string", description: "Organization employee identifier." },
    costCenter: { type: "string", description: "Organization cost center." },
    employeeType: { type: "string", description: "Organization employee type (e.g. full_time, contractor)." },
    primaryDepartmentId: { type: "string", description: "Primary department id for policy and delegated administration." },
    secondaryDepartmentIds: { type: "array", items: { type: "string" }, description: "Secondary department ids for directory and department groups." },
    phone: { type: "string", description: "Work phone number on the member's directory profile." },
    location: { type: "string", description: "Office or work location on the member's directory profile." },
    hiddenFromDirectory: { type: "boolean", description: "Whether the member is hidden from non-administrator directory search." },
    customAttributes: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] }, description: "Custom directory attribute values." },
  },
};
const invitationSchema: JsonSchema = {
  type: "object", required: ["id", "workspace", "email", "role", "invitedBy", "createdAt", "expiresAt"],
  properties: { id: { type: "string" }, workspace: { type: "string" }, email: { type: "string" }, role, invitedBy: { type: "string" }, createdAt: { type: "number" }, expiresAt: { type: "number" }, primaryDepartmentId: { type: "string" } },
};
const domainSchema: JsonSchema = {
  type: "object", required: ["domain", "workspace", "verification", "addedAt"],
  properties: { domain: { type: "string" }, workspace: { type: "string" }, verification: { type: "string" }, verifiedAt: { type: "number" }, addedAt: { type: "number" }, record: { type: "string" } },
};
const groupSchema: JsonSchema = {
  type: "object", required: ["id", "workspace", "name", "createdAt", "memberCount"],
  properties: {
    id: { type: "string" }, workspace: { type: "string" }, name: { type: "string" }, email: { type: "string" }, description: { type: "string" }, createdAt: { type: "number" }, memberCount: { type: "number" },
    policyOnly: { type: "boolean" },
    kind: { enum: ["standard", "department", "dynamic"], description: "Whether this is a standard group, an automatic department group (DEP-022), or a rule-computed dynamic group (BP57 Step C)." },
    departmentId: { type: "string", description: "For department groups: the department id this group tracks." },
    includeDescendants: { type: "boolean", description: "For department groups: true for 'this department and below', false for direct members only." },
    ruleExpression: { type: "string", description: "For dynamic groups: canonical human-readable CEL-compatible membership rule expression." },
    lastEvaluatedAt: { type: "number", description: "For dynamic groups: epoch milliseconds when membership was last recomputed." },
    membershipLocked: { type: "boolean", description: "True when the group carries IT policy exceptions and its membership is locked to IT administrators (DEP-017)." },
    membershipLockSettings: { type: "array", items: { type: "string" }, description: "Setting keys currently locking membership on this group." },
  },
};
const groupMemberSchema: JsonSchema = {
  type: "object", required: ["kind", "id", "name"],
  properties: { kind: { enum: ["user", "group"] }, id: { type: "string" }, name: { type: "string" }, email: { type: "string" }, role: { enum: [...groupRoles] } },
};
const userId: JsonSchema = { type: "string", description: "The member's user id, as organization.member.list gives it." };
const groupId: JsonSchema = { type: "string", description: "The group's id, as organization.group.list gives it." };
const none: JsonSchema & { type: "object" } = { type: "object", additionalProperties: false, properties: {} };

/** The rules of one organization's members, written once for the capabilities and for admitting people. */
function rules(repository: OrganizationRepository, adminPrivileges?: AdminPrivilegeService) {
  const deny = (message: string) => new WorkspaceError("forbidden", message);
  const isFullAdmin = async (context: ExecutionContext, store?: OrganizationRepository): Promise<boolean> => {
    const privs = store ? adminPrivileges?.withStore(store) : adminPrivileges;
    return isUnrestrictedOrgAdmin(context) || Boolean(await privs?.isUnrestrictedAdmin(context));
  };
  return {
    /** Administers the context's organization: its owners and administrators, and the deployment's administrators. */
    administering(context: ExecutionContext) {
      if (!administers(context.role) && !context.scopes.includes("admin")) throw deny("Only the organization's administrators can do this.");
    },
    /** Whether `context` holds unrestricted organization administration (owner, baseline admin, Super administrator, or deployment admin). */
    isFullAdmin,
    /** Sees the directory: every member but a guest. */
    member(context: ExecutionContext) {
      if (context.role === "guest") throw deny("Guests do not see the organization's directory.");
    },
    deployment(context: ExecutionContext) {
      if (!context.scopes.includes("admin")) throw deny("Only the deployment's administrators can do this.");
    },
    /**
     * Whether `context` may give `userId` the role and state asked for. Owners alone touch owners,
     * unrestricted organization admins alone touch administrators or members holding privileges the caller
     * does not hold, and the last active owner stays one.
     */
    async change(store: OrganizationRepository, context: ExecutionContext, target: string, next: { role?: WorkspaceRole; state?: MembershipState; remove?: boolean }) {
      const current = await store.member(context.workspace, target);
      if (!current) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
      const owner = originalWorkspaceRole(context) === "owner" || context.scopes.includes("admin");
      if ((current.role === "owner" || next.role === "owner") && !owner) throw deny("Only an owner can make someone an owner or change an owner.");
      const txPrivs = adminPrivileges?.withStore(store);
      const fullAdmin = await isFullAdmin(context, store);
      if ((current.role === "admin" || next.role === "admin") && !fullAdmin) {
        throw deny("Only an organization owner or Super administrator can assign, modify, suspend, or remove an organization administrator.");
      }
      if (!fullAdmin && txPrivs) {
        const targetAssignments = await txPrivs.assignmentsForUser(context.workspace, target, { includeInactive: true });
        for (const assignment of targetAssignments) {
          await txPrivs.assertCanManageAssignment(context, assignment);
        }
      }
      const losesOwner = current.role === "owner" && current.state === "active" && (next.remove || (next.role && next.role !== "owner") || next.state === "suspended");
      if (losesOwner && await store.owners(context.workspace) <= 1) throw new WorkspaceError("conflict", "An organization keeps at least one owner. Make someone else an owner first.");
      return current;
    },
  };
}

/** Publishes what changed in a membership, inside the change's transaction. */
export type MemberNews = (context: ExecutionContext, type: "organization.member.joined" | "organization.member.changed", data: Record<string, unknown>) => Promise<void>;

/** Publishes that the organization's name, who may join it or who sees a group's members changed, inside the change's transaction. */
export type OrganizationNews = (context: ExecutionContext, data: { fields: string[]; name?: string; joinPolicy?: JoinPolicy; groupMembers?: GroupMembersVisibility }) => Promise<void>;

/** The context of what a person does for themselves outside any request a capability served: joining, answering. */
const own = (user: User, workspace: string): ExecutionContext =>
  ({ workspace, actor: { id: user.id, name: user.name, kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: randomUUID() });

/** Who belongs where, as the accounts module and the server entry ask it (platform/server-core/src/memberships.ts). */
/** Cancels a person's tasks that wait their turn in an organization; one already running is asked to stop. */
export async function cancelWaiting(tasks: Tasks, workspace: string, userId: string): Promise<number> {
  const open = (await tasks.list({ workspace, actor: userId, states: ["queued", "waiting", "retrying", "running"], limit: 1000 })).filter((task) => !task.cancelRequested);
  let cancelled = 0;
  for (const task of open) if (await tasks.cancel(task.id)) cancelled++;
  return cancelled;
}

function acceptedPartner(invitation: Pick<InvitationFor, "id" | "invitedBy" | "destination">): AcceptedDestination | undefined {
  return invitation.destination && { ...invitation.destination, inviter: invitation.invitedBy, receipt: `partner-entered:${invitation.id}` };
}

async function memberArrival(repository: OrganizationRepository, context: ExecutionContext, mayOpen?: ReturnType<typeof invitationDestinations>) {
  if (!mayOpen) return;
  const destination = await repository.arrival(context.workspace, context.actor.id);
  return destination && await mayOpen(context, destination) ? destination : undefined;
}

export function membershipsOf(repository: OrganizationRepository, news: MemberNews = async () => undefined,
  /** Whose verified address an address is: the accounts module answers it (`ACCOUNT_ADDRESSES`), looked up when used. */
  addresses: () => AccountAddresses | undefined = () => undefined,
  mayOpen?: ReturnType<typeof invitationDestinations>, stillReads?: ReturnType<typeof partnerAccess>,
  trustedDomains?: () => TrustedDomains | undefined,
  seats?: () => SeatManagement | undefined): Memberships {
  const pending = async (store: OrganizationRepository, user: User, emailVerified: boolean, now: number) =>
    emailVerified && user.email ? await store.invitationsFor(user.email, now) : [];
  const assignInvitedDepartment = async (
    store: OrganizationRepository,
    workspace: string,
    userId: string,
    role: WorkspaceRole,
    primaryDepartmentId: string | undefined,
    now: number,
  ) => {
    if (role === "guest" || !primaryDepartmentId) return;
    const dept = await store.department(workspace, primaryDepartmentId);
    if (!dept || dept.state !== "active") return;
    await store.setMemberDepartments(workspace, userId, dept.id, [], now);
    await syncDepartmentGroups(store, workspace, [dept.id], now);
  };
  return {
    withTransactionReads: repository.withTransactionReads?.bind(repository),
    async of(user) {
      return (await repository.membershipsOf(user)).filter((entry) => entry.state === "active")
        .map(({ workspace, name, role }) => ({ id: workspace, name, role }));
    },
    async administrators(workspace) {
      return (await repository.members(workspace)).filter(member => member.state === "active" && administers(member.role)).map(member => member.userId).sort();
    },
    async roles(workspace, userIds) {
      if (!userIds.length) return new Map();
      if (userIds.length === 1) {
        const [user] = userIds;
        const member = (await repository.membershipsOf(user)).find((entry) => entry.workspace === workspace && entry.state === "active");
        return new Map(member ? [[user, member.role]] : []);
      }
      return new Map((await repository.activeRoles(workspace, userIds)).map(({ userId, role }) => [userId, role]));
    },
    async membership(workspace, userId) {
      // Whatever the state: an administrator acting on a suspended or departed member must still know their place (BP18, OFF1).
      const found = await repository.member(workspace, userId);
      if (!found) return undefined;
      return {
        role: found.role,
        state: found.state,
        ...(found.departedAt !== undefined ? { departedAt: found.departedAt } : {}),
        ...(found.erasedAt !== undefined ? { erasedAt: found.erasedAt } : {}),
      };
    },
    async membersByAddress(workspace, given) {
      const found = new Map<string, WorkspaceRole>();
      const asked = [...new Set(given.map((address) => address.trim().toLowerCase()).filter(Boolean))];
      const accounts = asked.length ? await addresses()?.accountsOf(asked) : undefined;
      if (!accounts?.size) return found;
      // Who holds an address is the accounts module's answer; whether they belong here, and how, is this module's.
      const roles = new Map((await repository.activeRoles(workspace, [...new Set([...accounts.values()].flat())])).map(({ userId, role }) => [userId, role]));
      for (const [address, holders] of accounts) {
        const held = holders.map((holder) => roles.get(holder)).filter((role): role is WorkspaceRole => role !== undefined);
        // An address two accounts hold verified counts as inside only where a member holding it is not a guest.
        if (held.length) found.set(address, held.find((role) => role !== "guest") ?? held[0]);
      }
      return found;
    },
    async memberRoleByEmail(workspace, email) {
      const target = email.trim().toLowerCase();
      if (!target) return undefined;
      const list = await repository.members(workspace);
      const matched = list.filter((entry) => entry.state === "active" && entry.email?.toLowerCase() === target);
      if (!matched.length) return undefined;
      return matched.find((entry) => entry.role !== "guest")?.role ?? matched[0].role;
    },
    admit: async ({ user, emailVerified, administrator, workspace: scopedWorkspace }, now) => {
      // Pre-check guest invitations against each organization's trusted-domains policy outside the write transaction.
      // Fail closed on refusal or error: skip disallowed guest invitations without blocking sign-in to other orgs.
      const allowedInvitations = new Set<string>();
      if (emailVerified && user.email) {
        for (const invitation of await repository.invitationsFor(user.email, now)) {
          if (scopedWorkspace && invitation.workspace !== scopedWorkspace) continue;
          if (invitation.role !== "guest") {
            allowedInvitations.add(invitation.id);
            continue;
          }
          try {
            await trustedDomains?.()?.checkAddress(invitation.workspace, invitation.email, "invite");
            allowedInvitations.add(invitation.id);
          } catch {
            // Leave disallowed or unverifiable guest invitations unredeemed.
          }
        }
      }
      return repository.atomically(async (store) => {
        const join = async (workspace: string, as: WorkspaceRole, source: string, destination?: AcceptedDestination, primaryDepartmentId?: string) => {
          if (await store.member(workspace, user.id)) return false;
          if (consumesSeat(as, "active") && seats?.()) {
            try {
              await seats()!.assertSeatAvailable(store, workspace, 1);
            } catch {
              // Organization is at hard seat capacity; skip automatic admission without blocking other workspaces.
              return false;
            }
          }
          await store.putMember(workspace, user.id, as, "active", source, now, destination);
          await assignInvitedDepartment(store, workspace, user.id, as, primaryDepartmentId, now);
          await syncDynamicGroups(store, workspace, now);
          await news(own(user, workspace), "organization.member.joined", { userId: user.id, role: as, source });
          return true;
        };
        // A deployment's administrator owns its first organization while nobody does; signing in first makes nobody one.
        if (!scopedWorkspace && administrator && await store.owners(DEFAULT_WORKSPACE) === 0) {
          const there = await store.member(DEFAULT_WORKSPACE, user.id);
          await store.putMember(DEFAULT_WORKSPACE, user.id, "owner", "active", there?.source ?? "administrator", there?.joinedAt ?? now);
        }
        if (emailVerified && user.email) {
          for (const invitation of await store.invitationsFor(user.email, now)) {
            if (scopedWorkspace && invitation.workspace !== scopedWorkspace) continue;
            if (!allowedInvitations.has(invitation.id)) continue;
            await join(invitation.workspace, invitation.role, "invitation", acceptedPartner(invitation), invitation.primaryDepartmentId);
            await store.removeInvitation(invitation.id);
          }
          const held = await store.domain(domainOf(user.email) ?? "");
          const holder = held?.verifiedAt && (!scopedWorkspace || held.workspace === scopedWorkspace)
            ? await store.organization(held.workspace) : undefined;
          if (holder && holder.joinPolicy !== "invitation") await join(holder.id, "member", "domain");
        }
        for (const workspace of await store.openOrganizations()) {
          if (scopedWorkspace && workspace !== scopedWorkspace) continue;
          await join(workspace, "member", "open");
        }
      });
    },
    async domainOwner(domain) {
      const entry = await repository.domain(domain.trim().toLowerCase());
      return entry ? { workspace: entry.workspace, verified: entry.verifiedAt !== undefined } : undefined;
    },
    async invitations({ user, emailVerified }, now) {
      const mine = new Set((await repository.membershipsOf(user.id)).map((entry) => entry.workspace));
      return (await pending(repository, user, emailVerified, now)).filter((entry) => !mine.has(entry.workspace))
        .map(({ id, workspace, workspaceName, role, invitedByName }): PendingInvitation => ({ id, workspace, workspaceName, role, invitedByName }));
    },
    async answer({ user, emailVerified }, id, accept, now) {
      if (accept) {
        const current = (await pending(repository, user, emailVerified, now)).find((entry) => entry.id === id);
        if (current?.role === "guest") await trustedDomains?.()?.checkAddress(current.workspace, current.email, "invite");
      }
      return repository.atomically(async (store) => {
        const invitation = (await pending(store, user, emailVerified, now)).find((entry) => entry.id === id);
        if (!invitation) throw new WorkspaceError("not_found", "That invitation is not for your verified address, or it has expired.");
        await store.removeInvitation(id);
        if (!accept) return undefined;
        const existing = await store.member(invitation.workspace, user.id);
        if (!existing) {
          if (consumesSeat(invitation.role, "active") && seats?.()) {
            await seats()!.assertSeatAvailable(store, invitation.workspace, 1);
          }
          await store.putMember(invitation.workspace, user.id, invitation.role, "active", "invitation", now, acceptedPartner(invitation));
          await assignInvitedDepartment(store, invitation.workspace, user.id, invitation.role, invitation.primaryDepartmentId, now);
          await syncDynamicGroups(store, invitation.workspace, now);
          await news(own(user, invitation.workspace), "organization.member.joined", { userId: user.id, role: invitation.role, source: "invitation" });
        }
        const joined = await store.member(invitation.workspace, user.id);
        if (joined?.state !== "active") return undefined;
        return { id: invitation.workspace, name: invitation.workspaceName, role: joined.role,
          ...(!existing && invitation.destination ? { invitationDestination: invitation.destination } : {}) };
      });
    },
    arrival: context => memberArrival(repository, context, mayOpen),
    async partnerForWork(workspace, invitee, arrivalEvent) {
      const accepted = await repository.acceptedDestination(workspace, invitee);
      if (!accepted?.inviter || accepted.receipt !== arrivalEvent || accepted.inviter === invitee || !stillReads) return;
      const people = await repository.members(workspace, [invitee, accepted.inviter]);
      const partner = people.find(person => person.userId === invitee && person.state === "active");
      const inviter = people.find(person => person.userId === accepted.inviter && person.state === "active");
      if (!partner || !inviter) return;
      const destination = { type: accepted.type, id: accepted.id };
      for (const member of [partner, inviter]) {
        const context = { ...own({ id: member.userId, name: member.name }, workspace), role: member.role };
        if (!await stillReads(context, destination)) return;
      }
      return { inviter: inviter.userId, destination };
    },
    groupExists: async (workspace, groupId) => Boolean(await repository.group(workspace, groupId)),
    groupInfo: async (workspace, groupId) => {
      const group = await repository.group(workspace, groupId);
      if (!group) return undefined;
      return {
        id: group.id,
        kind: group.kind ?? "standard",
        policyOnly: group.policyOnly,
        ...(group.departmentId ? { departmentId: group.departmentId } : {}),
        ...(group.kind === "department" ? { includeDescendants: Boolean(group.includeDescendants) } : {}),
      };
    },
    departmentExists: async (workspace, departmentId) => {
      const dept = await repository.department(workspace, departmentId);
      return Boolean(dept && dept.state === "active");
    },
    async previewDepartments(workspace, userId, assignment) {
      // Run the same materializers as a move. Roll back even on success, before exposing the projection.
      const rollback = new Error("Preview complete");
      let result: { departments: string[]; groups: string[]; direct: string[]; audiences: string[] } | undefined;
      try {
        await repository.atomically(async store => {
          const member = await store.member(workspace, userId);
          if (member?.state !== "active" || member.role === "guest") throw new WorkspaceError("invalid_input", "Select an active member.");
          const { primaryDepartmentId: primary, secondaryDepartmentIds: secondary } = assignment;
          if (!primary && secondary.length) throw new WorkspaceError("invalid_input", "Secondary departments need a primary department.");
          const next = primary ? [primary, ...secondary] : secondary;
          if (new Set(next).size !== next.length) throw new WorkspaceError("invalid_input", "A department may be selected only once.");
          const departments = await store.departments(workspace, { includeArchived: false });
          const byId = new Map(departments.map(d => [d.id, d]));
          if (next.some(id => !byId.has(id))) throw new WorkspaceError("invalid_input", "Select active departments in this organization.");
          const before = await store.memberDepartments(workspace, userId);
          const touched = [...new Set([...next, ...before.secondaryDepartmentIds, ...(before.primaryDepartmentId ? [before.primaryDepartmentId] : [])])];
          const now = Date.now();
          await store.setMemberDepartments(workspace, userId, primary, secondary, now);
          if (touched.length) await syncDepartmentGroups(store, workspace, touched, now);
          await syncDynamicGroups(store, workspace, now);
          const groups = await store.groupsOf(workspace, userId);
          const direct = (await store.allGroupMemberEdges(workspace))
            .filter(e => e.memberKind === "user" && e.memberId === userId).map(e => e.groupId);
          result = { departments: primary ? ancestorIdsOf(byId.get(primary)!.path) : [], groups, direct,
            audiences: await targetAudiencesForUser(store, workspace, userId) };
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      }
      if (!result) throw new WorkspaceError("conflict", "Could not preview the transfer.");
      return result;
    },
    memberDepartments: (workspace, userId) => repository.memberDepartments(workspace, userId),
    departmentChain: async (workspace, target) => {
      let departmentId = target.department;
      if (!departmentId && target.user) {
        departmentId = (await repository.memberDepartments(workspace, target.user)).primaryDepartmentId ?? undefined;
      }
      if (!departmentId) return [];
      const dept = await repository.department(workspace, departmentId);
      return dept ? ancestorIdsOf(dept.path) : [];
    },
    listDepartments: async (workspace) => {
      const depts = await repository.departments(workspace, { includeArchived: false });
      const byId = new Map(depts.map((d) => [d.id, d]));
      return depts.map((d) => ({
        id: d.id,
        parentId: d.parentId,
        name: d.name,
        displayPath: formatDepartmentPath(ancestorIdsOf(d.path).map((id) => byId.get(id)?.name ?? id)),
      }));
    },
    adminScopesFor: (workspace, userId) => activeAdminScopesFor(repository, workspace, userId),
    checkDepartmentAdmin: (workspace, userId, departmentId, privilege, options) => matchDepartmentAdmin(repository, workspace, userId, departmentId, privilege, options),
    checkMemberAdmin: (workspace, userId, targetUserId, privilege) => matchMemberAdmin(repository, workspace, userId, targetUserId, privilege),
    scopedMemberIds: (workspace, userId, privilege) => scopedMemberIdsFor(repository, workspace, userId, privilege),
    groupsOf: (workspace, userId) => repository.groupsOf(workspace, userId),
    async groupNames(workspace, groupIds) {
      const names = new Map<string, string>();
      for (const id of new Set(groupIds)) {
        const group = await repository.group(workspace, id);
        if (group && group.workspace === workspace) names.set(id, group.name);
      }
      return names;
    },
    async people(workspace, userIds) {
      if (!userIds.length) return [];
      return (await repository.members(workspace, userIds))
        .map((member) => ({ id: member.userId, name: member.name, ...(member.email ? { email: member.email } : {}), ...(member.picture ? { picture: member.picture } : {}) }));
    },
    async invitationLink(tokenHash, now) {
      const found = await repository.invitationByLink(tokenHash, now);
      return found && { workspace: found.workspace, workspaceName: found.workspaceName, invitedByName: found.invitedByName, email: found.email, role: found.role };
    },
    // The link is taken in the transaction that makes the membership: a second opening finds nothing.
    async redeemLink(tokenHash, user, now) {
      const preview = await repository.invitationByLink(tokenHash, now);
      if (preview?.role === "guest") await trustedDomains?.()?.checkAddress(preview.workspace, preview.email, "invite");
      return repository.atomically(async (store) => {
        const invitation = await store.takeInvitationByLink(tokenHash, now);
        if (!invitation) return undefined;
        if (!await store.member(invitation.workspace, user.id)) {
          if (consumesSeat(invitation.role, "active") && seats?.()) {
            await seats()!.assertSeatAvailable(store, invitation.workspace, 1);
          }
          await store.putMember(invitation.workspace, user.id, invitation.role, "active", "invitation", now, acceptedPartner(invitation));
          await assignInvitedDepartment(store, invitation.workspace, user.id, invitation.role, invitation.primaryDepartmentId, now);
          await syncDynamicGroups(store, invitation.workspace, now);
          await news(own(user, invitation.workspace), "organization.member.joined", { userId: user.id, role: invitation.role, source: "invitation" });
        }
        const joined = await store.member(invitation.workspace, user.id);
        return joined?.state === "active" ? { id: invitation.workspace, name: invitation.workspaceName, role: joined.role } : undefined;
      });
    },
    async local(): Promise<WorkspaceSummary> {
      const organization = await repository.organization(DEFAULT_WORKSPACE);
      return { id: DEFAULT_WORKSPACE, name: organization?.name ?? "My organization", role: "owner" };
    },
  };
}

/** The organization's capabilities: its profile, members, invitations, domains and groups. */
export function organizationCapabilities(repository: OrganizationRepository, options: {
  duties?: MemberDuties[];
  events?: Events;
  verifyDomain?: (domain: string) => Promise<string[][]>; news?: MemberNews; organizationNews?: OrganizationNews;
  configuration?: ConfigurationService;
  /** Personal sign-in methods supplied by the active identity provider; accountless workspaces have one organization. */
  hasAccounts?: () => boolean;
  /** The page's origin, for invitation links; without it no link is made. */
  page?: string;
  /** Mail the workspace sends, where it can: an invitation's link goes out by it. */
  mail?: OutboundMail;
  mayOpen?: ReturnType<typeof invitationDestinations>;
  entered?: (context: ExecutionContext, receipt: string) => Promise<void>;
  welcome?: ReturnType<typeof memberIntroduction>;
  trustedDomains?: TrustedDomains;
  seats?: SeatManagement;
  chatSpaces?: () => DepartmentChatSpaces | undefined;
  adminPrivileges?: AdminPrivilegeService;
  log?: (error: unknown) => void;
} = {}): Capability[] {
  const news = options.news ?? (async () => undefined);
  const check = rules(repository, options.adminPrivileges);
  const sightOfGroups = groupSight(repository);
  const lookup = options.verifyDomain ?? ((domain: string) => resolveTxt(domain));
  const named = (value: unknown, what = "A name") => {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) throw new WorkspaceError("invalid_input", `${what} is needed.`);
    return text;
  };
  const group = async (context: ExecutionContext, id: string, store = repository) => {
    const found = await store.group(context.workspace, id);
    if (!found || (found.policyOnly && !isOrgAdmin(context))) throw new WorkspaceError("not_found", "There is no such group in this organization.");
    return found;
  };
  const transitiveGroupExceptions = async (workspace: string, id: string, store = repository): Promise<string[]> => {
    if (!options.configuration) return [];
    const groupIds = await transitiveGroupIdsAffectingLocks(store, workspace, id);
    const keys = new Set<string>();
    for (const gid of groupIds) {
      for (const settingKey of await options.configuration.groupExceptions(workspace, gid)) keys.add(settingKey);
    }
    return [...keys].sort();
  };
  const enrichGroup = async (workspace: string, entry: Awaited<ReturnType<OrganizationRepository["group"]>>) => {
    if (!entry) return entry;
    const locks = await transitiveGroupExceptions(workspace, entry.id);
    return locks.length ? { ...entry, membershipLocked: true, membershipLockSettings: locks } : { ...entry, membershipLocked: false };
  };
  const capability = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
    extra?: Partial<Pick<Capability<Input>, "explainAdminRefusal" | "availability">>,
  ): Capability =>
    ({ definition, run: run as Capability["run"], ...(extra as Partial<Capability>) });
  const explainGroupMembershipRefusal = async (input: { id?: string }, context: ExecutionContext): Promise<string | undefined> => {
    if (!context.role || context.role === "guest" || !input.id) return undefined;
    const existing = await repository.group(context.workspace, input.id);
    if (existing?.kind === "department") {
      return "Department groups are managed automatically from the department tree and cannot be edited manually.";
    }
    if (existing?.kind === "dynamic") {
      return "Dynamic group membership is computed automatically from its rule and cannot be edited manually.";
    }
    if (existing) {
      const locks = await transitiveGroupExceptions(context.workspace, input.id);
      if (locks.length > 0) {
        return `This group's membership is locked to IT administrators because it carries policy exceptions.`;
      }
    }
    return undefined;
  };

  return [
    capability({
      ...query, ...directory, ...memberWelcome, acts: [{ act: "read", resource: "organization.organization" }],
    }, async (_input, context) => {
      const member = await repository.member(context.workspace, context.actor.id);
      if (member?.state !== "active") throw new WorkspaceError("forbidden", "An active membership is needed to read this welcome.");
      return options.welcome?.(context) ?? { workspace: context.workspace, skills: [] };
    }),
    capability({
      ...query, ...directory, ...invitationArrival, acts: [{ act: "read", resource: "organization.invitation" }],
    }, async (_input, context) => {
      const destination = await memberArrival(repository, context, options.mayOpen);
      return { workspace: context.workspace, ...(destination && { destination }) };
    }),
    capability<{ destination: InvitationDestination }>({
      ...command, ...directory, ...enterInvitation, idempotent: true, requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "organization.member" }],
    }, async ({ destination }, context) => {
      const accepted = await repository.acceptedDestination(context.workspace, context.actor.id);
      if (!accepted || accepted.type !== destination.type || accepted.id !== destination.id || !await options.mayOpen?.(context, destination)) return { workspace: context.workspace };
      if (accepted.receipt) await options.entered?.(context, accepted.receipt);
      return { workspace: context.workspace, destination: { type: accepted.type, id: accepted.id } };
    }),
    capability<Record<string, never>>({
      ...query, ...directory, id: "organization.organization.get", acts: [{ act: "read", resource: "organization.organization" }],
      description: "The organization the caller works in: its name, who may join it without an invitation, and the caller's role there.",
      input: none, output: organizationSchema,
    }, async (_input, context) => {
      const found = await repository.organization(context.workspace);
      if (!found) throw new WorkspaceError("not_found", "This organization no longer exists.");
      const heads = await check.isFullAdmin(context) ? { headIds: await repository.organizationHeads(context.workspace) } : {};
      return { ...found, ...heads, ...(context.role ? { role: context.role } : {}) };
    }),
    capability<{ name?: string; joinPolicy?: JoinPolicy; groupMembers?: GroupMembersVisibility; headIds?: string[]; expectedHeadIds?: string[] }>({
      ...command, ...admin, id: "organization.organization.update", idempotent: true,
      acts: [{ act: "set_policy", resource: "organization.organization" }],
      description: "Designates business heads without changing their access, renames the organization, changes who may join it without an invitation (only those invited, also people with a verified address at one of its verified domains, or everyone the deployment lets sign in), or who sees a group's members on its card and in organization.group.members (everyone in the organization, or only the people in the group; its administrators always do).",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          name: { type: "string" }, joinPolicy: { enum: [...joinPolicies] },
          headIds: { type: "array", uniqueItems: true, items: userId, description: "Ordered active non-guest members responsible for business approvals. Requires unrestricted administration." },
          expectedHeadIds: { type: "array", items: userId, description: "Reject a stale change to the business heads." },
          groupMembers: { enum: [...groupMembersVisibilities], description: "organization: everyone who finds a group sees its members; members: only the people in it, and its administrators." },
        },
      },
      output: organizationSchema,
    }, async ({ name, joinPolicy, groupMembers, headIds, expectedHeadIds }, context) => {
      check.administering(context);
      // Opening an organization to everyone the deployment admits is the deployment's decision, not its own.
      if (joinPolicy === "anyone") check.deployment(context);
      const renamed = name === undefined ? undefined : named(name);
      return repository.atomically(async (store) => {
        const before = await store.organization(context.workspace);
        if (!before) throw new WorkspaceError("not_found", "This organization no longer exists.");
        const changed: { name?: string; joinPolicy?: JoinPolicy; groupMembers?: GroupMembersVisibility } = {};
        let headsChanged = false;
        if (headIds !== undefined) {
          if (!await check.isFullAdmin(context, store)) throw new WorkspaceError("forbidden", "Only an unrestricted organization administrator can assign business heads.");
          const previous = await store.organizationHeads(context.workspace);
          if (expectedHeadIds && JSON.stringify(expectedHeadIds) !== JSON.stringify(previous)) {
            throw new WorkspaceError("conflict", "The business heads have changed. Refresh before saving.");
          }
          const active = await store.activeRoles(context.workspace, headIds);
          if (active.length !== headIds.length || active.some(member => member.role === "guest")) {
            throw new WorkspaceError("invalid_input", "Business heads must be active non-guest members of this organization.");
          }
          if (JSON.stringify(previous) !== JSON.stringify(headIds)) {
            await store.setOrganizationHeads(context.workspace, headIds);
            headsChanged = true;
          }
        }
        if (renamed !== undefined && renamed !== before.name) { await store.rename(context.workspace, renamed); changed.name = renamed; }
        if (joinPolicy && joinPolicy !== before.joinPolicy) { await store.setJoinPolicy(context.workspace, joinPolicy); changed.joinPolicy = joinPolicy; }
        if (groupMembers && groupMembers !== (before.groupMembers ?? "organization")) { await store.setGroupMembers(context.workspace, groupMembers); changed.groupMembers = groupMembers; }
        const fields = Object.keys(changed);
        // Organization events also reach consumers without directory administration.
        if (headsChanged) fields.push("headIds");
        if (fields.length) await options.organizationNews?.(context, { fields, ...changed });
        return store.organization(context.workspace);
      });
    }),
    capability<Record<string, never>>({
      ...query, ...admin, id: "organization.organization.list", acts: [{ act: "read", resource: "organization.organization" }],
      description: "Every organization of the deployment, with how many active members each has. For the deployment's administrators.",
      input: none, output: { type: "array", items: organizationSchema },
    }, async (_input, context) => {
      check.deployment(context);
      return repository.organizations();
    }),
    capability<{ name: string; owner?: string }>({
      ...command, ...admin, id: "organization.organization.create", idempotent: false,
      acts: [{ act: "create", resource: "organization.organization", reaches: ["people"] }],
      description: "Makes an organization, with the caller as its first owner and, when an address is given, an invitation to it as an owner too. New organizations let in only those they invite until their administrators verify a domain. For the deployment's administrators.",
      input: { type: "object", required: ["name"], additionalProperties: false, properties: { name: { type: "string" }, owner: { type: "string", description: "The address of someone to invite as an owner." } } },
      output: organizationSchema,
    }, async ({ name, owner }, context) => {
      check.deployment(context);
      if (!options.hasAccounts?.()) throw new WorkspaceError("unsupported", "A workspace without accounts has one organization. Turn accounts on to have more.");
      if (owner !== undefined && !EMAIL.test(owner.trim())) throw new WorkspaceError("invalid_input", "That is not an email address.");
      const now = Date.now();
      const organization = { id: randomUUID(), name: named(name), joinPolicy: "invitation" as const, createdAt: now };
      await repository.atomically(async (store) => {
        await store.putOrganization({ ...organization, createdBy: context.actor.id });
        await store.putMember(organization.id, context.actor.id, "owner", "active", "created", now);
        await news({ ...context, workspace: organization.id }, "organization.member.joined", { userId: context.actor.id, role: "owner", source: "created" });
        if (owner) await store.putInvitation({ id: randomUUID(), workspace: organization.id, email: owner.trim().toLowerCase(), role: "owner", invitedBy: context.actor.id, createdAt: now, expiresAt: now + INVITATION_LIFE });
      });
      return { ...organization, members: 1 };
    }),

    capability<{ responsibilitiesFor?: string; query?: string; department?: string; activeOnly?: boolean; limit?: number; offset?: number; ids?: string[] }>({
      ...query, ...directory, id: "organization.member.list", acts: [{ act: "read", resource: "organization.member" }],
      description: "The members of the organization, by name: each with their address, role (owner, admin, member or guest), whether they are active or suspended, how they joined, and their profile and department assignments when set. Filter by name or email, active state, user IDs or direct department membership. Use limit and offset to page. Guests do not see it.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          responsibilitiesFor: { type: "string", minLength: 1, description: "Return just this member with business and group responsibilities. Unrestricted administrators only." },
          query: { type: "string", maxLength: 200 }, department: { type: "string" }, activeOnly: { type: "boolean" },
          ids: { type: "array", items: { type: "string" }, maxItems: 200 },
          limit: { type: "integer", minimum: 1, maximum: 200 }, offset: { type: "integer", minimum: 0 },
        },
      }, output: { type: "array", items: memberSchema },
    }, async (input, context) => {
      check.member(context);
      const { responsibilitiesFor } = input;
      if (responsibilitiesFor) {
        if (!await check.isFullAdmin(context)) throw new WorkspaceError("forbidden", "Only unrestricted administrators can preview a handover.");
        const member = await repository.member(context.workspace, responsibilitiesFor);
        if (!member || member.state === "departed") throw new WorkspaceError("not_found", "This member is no longer in the directory.");
        const responsibilities = await responsibilitiesOf(repository, context.workspace, responsibilitiesFor);
        const grants = await options.adminPrivileges?.assignmentsForUser(context.workspace, member.userId, { includeInactive: true });
        if (grants?.length) responsibilities.adminAssignments = grants.map(grant => grant.id);
        const assets = (await Promise.all((options.duties ?? []).map(provider => provider.preview(context.workspace, responsibilitiesFor)))).flat();
        if (assets.length) responsibilities.assets = assets;
        return [{ ...member, responsibilities }];
      }
      const visible = await visibleDepartmentIdsFor(repository, options.configuration, context);
      if (input.department && visible && !visible.has(input.department)) return [];
      const list = await repository.memberPage(context.workspace, input, input.ids);
      const selected = input.limit || input.ids || input.query || input.department ? list.map(member => member.userId) : undefined;
      const departmentsByMember = await repository.allMemberDepartments(context.workspace, selected);
      return list.map((member) => {
        const assigned = departmentsByMember.get(member.userId);
        const primary = assigned?.primaryDepartmentId && (!visible || visible.has(assigned.primaryDepartmentId)) ? assigned.primaryDepartmentId : undefined;
        const secondary = (assigned?.secondaryDepartmentIds ?? []).filter((id) => !visible || visible.has(id));
        return {
          ...member,
          ...(primary ? { primaryDepartmentId: primary } : {}),
          ...(secondary.length ? { secondaryDepartmentIds: secondary } : {}),
        };
      });
    }),
    capability<{ userId: string; role?: WorkspaceRole; state?: MembershipState }>({
      ...command, ...admin, id: "organization.member.update", idempotent: true,
      acts: [{ act: "change_role", resource: "organization.member" }],
      description: "Changes a member's role, or suspends them or makes them active again. A suspended member cannot work in this organization and keeps their files; it changes nothing in their other organizations. Owners alone make or change owners, and the last owner stays one. Department administrators with people.manage may suspend or reactivate non-admin members in their scope.",
      input: { type: "object", required: ["userId"], additionalProperties: false, properties: { userId, role, state: { enum: ["active", "suspended"] } } },
      output: memberSchema,
    }, async ({ userId: target, role: nextRole, state }, context) => {
      let touchedDepts: string[] = [];
      let consumedSeat = false;
      const updated = await repository.atomically(async (store) => {
        if (!isOrgAdmin(context)) {
          if (nextRole !== undefined) {
            throw new WorkspaceError("forbidden", "Department administrators cannot change organization roles.");
          }
          await requireOrgOrMemberAdmin(
            store, context, target, "people.manage",
            "Only organization administrators or department administrators with people.manage over this member's primary department can update them.",
          );
        }
        const current = await check.change(store, context, target, { role: nextRole, state });
        if (current.state === "departed") {
          throw new WorkspaceError("conflict", "This member is departed. Use organization.member.rehire to restore them.");
        }
        const resolvedRole = nextRole ?? current.role;
        const resolvedState = state ?? current.state;
        if (resolvedRole === "guest" && current.role !== "guest") await retireGroupRoles(store, context, target, options.events);
        if (!consumesSeat(current.role, current.state) && consumesSeat(resolvedRole, resolvedState) && options.seats) {
          await options.seats.assertSeatAvailable(store, context.workspace, 1);
          consumedSeat = true;
        }
        await store.putMember(context.workspace, target, resolvedRole, resolvedState, current.source, current.joinedAt);
        if ((state !== undefined && state !== current.state) || (nextRole !== undefined && nextRole !== current.role)) {
          const depts = await store.memberDepartments(context.workspace, target);
          touchedDepts = [...new Set([...(depts.primaryDepartmentId ? [depts.primaryDepartmentId] : []), ...depts.secondaryDepartmentIds])];
          if (touchedDepts.length) await syncDepartmentGroups(store, context.workspace, touchedDepts);
          await syncDynamicGroups(store, context.workspace);
        }
        await news(context, "organization.member.changed", { userId: target, role: nextRole ?? current.role, state: state ?? current.state });
        return store.member(context.workspace, target);
      });
      noteAudit(context, {
        service: "organization",
        resource: { workspace: context.workspace, type: "organization.member", id: target },
        profileChange: {
          targetUserId: target,
          changeKind: "member_role",
          fields: [...(nextRole !== undefined ? ["role"] : []), ...(state !== undefined ? ["state"] : [])],
          source: "admin",
        },
      });
      if (consumedSeat && options.seats) {
        await options.seats.notifyThresholdIfNeeded(context, context.workspace);
      }
      if (touchedDepts.length) {
        await syncLinkedChatSpaces({ repository, chatSpaces: options.chatSpaces, context, touchedDepartmentIds: touchedDepts, log: options.log });
      }
      options.adminPrivileges?.invalidate(context.workspace);
      return updated;
    }),
    capability<{ userId: string }>({
      ...command, ...admin, id: "organization.member.remove", idempotent: true, effect: "destructive",
      acts: [{ act: "remove_member", resource: "organization.member" }],
      description: "Removes someone from the organization. Their account stays, as do the files they own here; they lose every access the membership gave them (AUTH-10). Department administrators with people.manage may remove non-admin members in their scope.",
      input: { type: "object", required: ["userId"], additionalProperties: false, properties: { userId } },
      output: { type: "object", required: ["removed"], properties: { removed: { type: "string" } } },
    }, async ({ userId: target }, context) => {
      let touchedDepts: string[] = [];
      await repository.atomically(async (store) => {
        if (!isOrgAdmin(context)) {
          await requireOrgOrMemberAdmin(
            store, context, target, "people.manage",
            "Only organization administrators or department administrators with people.manage over this member's primary department can remove them.",
          );
        }
        await check.change(store, context, target, { remove: true });
        const depts = await store.memberDepartments(context.workspace, target);
        touchedDepts = [...new Set([...(depts.primaryDepartmentId ? [depts.primaryDepartmentId] : []), ...depts.secondaryDepartmentIds])];
        await requireGroupHandover(store, context.workspace, target);
        await store.removeMember(context.workspace, target);
        if (touchedDepts.length) await syncDepartmentGroups(store, context.workspace, touchedDepts);
        await syncDynamicGroups(store, context.workspace);
        await news(context, "organization.member.changed", { userId: target, removed: true });
      });
      noteAudit(context, {
        service: "organization",
        resource: { workspace: context.workspace, type: "organization.member", id: target },
        profileChange: { targetUserId: target, changeKind: "member_role", fields: ["removed"], source: "admin" },
      });
      if (touchedDepts.length) {
        await syncLinkedChatSpaces({ repository, chatSpaces: options.chatSpaces, context, touchedDepartmentIds: touchedDepts, log: options.log });
      }
      options.adminPrivileges?.invalidate(context.workspace);
      return { removed: target };
    }),

    capability<Record<string, never>>({
      ...query, ...admin, id: "organization.invitation.list", acts: [{ act: "read", resource: "organization.invitation" }],
      description: "The addresses invited to the organization that have not signed in yet, with the role each was invited as and when the invitation ends.",
      input: none, output: { type: "array", items: invitationSchema },
    }, async (_input, context) => {
      check.administering(context);
      return repository.invitations(context.workspace);
    }),
    capability<CreateInvitationInput>({
      ...command, ...admin, id: "organization.invitation.create", idempotent: false, oneTimeResult: true,
      acts: [{ act: "send_invitation", resource: "organization.invitation", reaches: ["people", "outside"], undo: "organization.invitation.revoke" }],
      description: "Invites an address to the organization as a member, guest, admin or owner. Whoever signs in with that address, verified by their sign-in provider, joins. With link true the answer also carries a link, shown only in this answer, that makes an account of the workspace's own for that address once, or lets someone signed in join; where the workspace sends mail, the link is mailed instead when link is left out. An invitation lasts 30 days; inviting the same address again renews it and ends its earlier link. An optional destination names a readable document or Chat space and grants no access to it.",
      input: createInvitationInput,
      output: { ...invitationSchema, properties: { ...(invitationSchema.properties as Record<string, JsonSchema>), link: { type: "string", description: "The invitation's link, shown only in this answer." } } },
    }, async ({ email, role: as = "member", link, destination, primaryDepartmentId }, context) => {
      check.administering(context);
      if (as === "owner" && originalWorkspaceRole(context) !== "owner" && !context.scopes.includes("admin")) {
        throw new WorkspaceError("forbidden", "Only an owner can invite an owner.");
      }
      if (as === "admin" && !(await check.isFullAdmin(context))) {
        throw new WorkspaceError("forbidden", "Only an organization owner or Super administrator can invite an organization administrator.");
      }
      const address = email.trim().toLowerCase();
      if (!EMAIL.test(address)) throw new WorkspaceError("invalid_input", "That is not an email address.");
      const primaryDept = primaryDepartmentId?.trim() || undefined;
      if (as === "guest" && primaryDept) {
        throw new WorkspaceError("invalid_input", "Guests cannot be assigned to a department.");
      }
      if (as === "guest") await options.trustedDomains?.checkAddress(context.workspace, address, "invite");
      if (destination && !await options.mayOpen?.(context, destination)) {
        throw new WorkspaceError("not_found", "The invitation destination is unavailable.");
      }
      const now = Date.now();
      const invitation: Invitation = {
        id: randomUUID(), workspace: context.workspace, email: address, role: as, invitedBy: context.actor.id, createdAt: now, expiresAt: now + INVITATION_LIFE,
        ...(primaryDept ? { primaryDepartmentId: primaryDept } : {}),
      };
      await repository.atomically(async (store) => {
        if (as !== "guest") {
          const activeDepts = await store.departments(context.workspace, { includeArchived: false });
          if (primaryDept) {
            if (!activeDepts.some((dept) => dept.id === primaryDept)) {
              throw new WorkspaceError("not_found", "The chosen primary department does not exist or is archived.");
            }
          } else if (activeDepts.length > 0) {
            throw new WorkspaceError("invalid_input", "Choose a primary department when inviting a member to an organization that has departments.");
          }
        }
        if (consumesSeat(as, "active") && options.seats) {
          await options.seats.assertSeatAvailable(store, context.workspace, 1, {
            includePendingInvitations: true,
            ignoreInvitationEmail: address,
          });
        }
        await store.putInvitation(invitation, destination);
      });
      if (consumesSeat(as, "active") && options.seats) {
        await options.seats.notifyThresholdIfNeeded(context, context.workspace);
      }
      // A link is a random token in the page's fragment, kept as its SHA-256: a copy of the database joins nobody.
      // Mailed only where the organization sends mail (K3): the port is there even where nothing leaves.
      const mails = options.mail !== undefined && (await options.mail.ready?.(context.workspace) ?? true);
      if (!options.page || (!link && !mails)) return invitation;
      const token = randomBytes(32).toString("base64url");
      await repository.setInvitationLink(invitation.id, linkHash(token));
      const joinAddress = `${options.page}/#/join/${token}`;
      if (link) return { ...invitation, link: joinAddress };
      const organizationName = (await repository.organization(context.workspace))?.name ?? context.workspace;
      await options.mail!.send({
        workspace: context.workspace, to: address, subject: `${context.actor.name} invited you to ${organizationName}`,
        text: `${context.actor.name} invited you to ${organizationName} on Open Workspace.\n\nOpen this link to join. It works once, until ${new Date(invitation.expiresAt).toUTCString()}:\n${joinAddress}\n`,
      });
      return invitation;
    }),
    capability<{ id: string }>({
      ...command, ...admin, id: "organization.invitation.revoke", idempotent: true,
      acts: [{ act: "revoke", resource: "organization.invitation" }],
      description: "Withdraws an invitation that has not been taken up, by the id organization.invitation.list gives: its address can no longer join through it. Answers with that id.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } },
      output: { type: "object", required: ["revoked"], properties: { revoked: { type: "string" } } },
    }, async ({ id }, context) => {
      check.administering(context);
      const invitation = await repository.invitation(id);
      if (!invitation || invitation.workspace !== context.workspace) throw new WorkspaceError("not_found", "There is no such invitation in this organization.");
      await repository.removeInvitation(id);
      return { revoked: id };
    }),

    capability<Record<string, never>>({
      ...query, ...admin, id: "organization.domain.list", acts: [{ act: "read", resource: "organization.domain" }],
      description: "The domains the organization holds, each with whether it is verified and the DNS TXT record that verifies it.",
      input: none, output: { type: "array", items: domainSchema },
    }, async (_input, context) => {
      check.administering(context);
      return (await repository.domains(context.workspace)).map((entry) => ({ ...entry, record: verificationRecord(entry.verification) }));
    }),
    capability<{ domain: string }>({
      ...command, ...admin, id: "organization.domain.add", idempotent: true,
      acts: [{ act: "create", resource: "organization.domain" }],
      description: "Adds a domain the organization holds. It admits nobody until it is verified: by a DNS TXT record the answer gives, or by the deployment's administrators.",
      input: { type: "object", required: ["domain"], additionalProperties: false, properties: { domain: { type: "string" } } },
      output: domainSchema,
    }, async ({ domain }, context) => {
      check.administering(context);
      const name = domain.trim().toLowerCase();
      if (!DOMAIN.test(name)) throw new WorkspaceError("invalid_input", "That is not a domain name, such as example.com.");
      const there = await repository.domain(name);
      if (there && there.workspace !== context.workspace) throw new WorkspaceError("conflict", "Another organization of this deployment holds that domain.");
      const entry = there ?? { domain: name, workspace: context.workspace, verification: randomBytes(16).toString("hex"), addedAt: Date.now() };
      await repository.putDomain(entry);
      return { ...entry, record: verificationRecord(entry.verification) };
    }),
    capability<{ domain: string }>({
      ...command, ...admin, id: "organization.domain.verify", idempotent: true, openWorld: true,
      acts: [{ act: "verify_domain", resource: "organization.domain", reaches: ["outside"] }],
      description: "Verifies a domain: looks for its TXT record in DNS, or, for the deployment's administrators, takes their word for it. A verified domain lets in people with a verified address there when the organization's join policy allows it.",
      input: { type: "object", required: ["domain"], additionalProperties: false, properties: { domain: { type: "string" } } },
      output: domainSchema,
    }, async ({ domain }, context) => {
      check.administering(context);
      const entry = await repository.domain(domain.trim().toLowerCase());
      if (!entry || entry.workspace !== context.workspace) throw new WorkspaceError("not_found", "This organization does not hold that domain. Add it first.");
      if (!entry.verifiedAt && !context.scopes.includes("admin")) {
        const records = await lookup(entry.domain).catch(() => [] as string[][]);
        if (!records.some((parts) => parts.join("") === verificationRecord(entry.verification))) {
          throw new WorkspaceError("precondition_failed", `The TXT record ${verificationRecord(entry.verification)} was not found at ${entry.domain}. DNS can take a while to change; try again later.`);
        }
      }
      const verified = { ...entry, verifiedAt: entry.verifiedAt ?? Date.now() };
      await repository.putDomain(verified);
      return { ...verified, record: verificationRecord(verified.verification) };
    }),
    capability<{ domain: string }>({
      ...command, ...admin, id: "organization.domain.remove", idempotent: true,
      acts: [{ act: "delete", resource: "organization.domain" }],
      description: "Gives up a domain the organization holds, so that nobody joins through it from now on. Members who joined through it stay members. Answers with the domain.",
      input: { type: "object", required: ["domain"], additionalProperties: false, properties: { domain: { type: "string" } } },
      output: { type: "object", required: ["removed"], properties: { removed: { type: "string" } } },
    }, async ({ domain }, context) => {
      check.administering(context);
      const entry = await repository.domain(domain.trim().toLowerCase());
      if (!entry || entry.workspace !== context.workspace) throw new WorkspaceError("not_found", "This organization does not hold that domain.");
      await repository.removeDomain(entry.domain);
      return { removed: entry.domain };
    }),

    capability<Record<string, never>>({
      ...query, ...directory, id: "organization.group.list", acts: [{ act: "read", resource: "organization.group" }],
      description: "The organization's groups, by name, each with its address, description, how many members it has directly, and whether IT policy exceptions lock its membership. A group can be given access as one, and can hold other groups. Guests do not see it.",
      input: none, output: { type: "array", items: groupSchema },
    }, async (_input, context) => {
      check.member(context);
      const [list, allDepartments] = await Promise.all([
        repository.groups(context.workspace),
        repository.departments(context.workspace, { includeArchived: true }),
      ]);
      const visible = await visibleDepartmentIdsFor(repository, options.configuration, context, allDepartments);
      const filtered = list.filter((entry) => entry.kind !== "department" || !entry.departmentId || !visible || visible.has(entry.departmentId));
      if (!isOrgAdmin(context)) {
        const settings = await repository.allGroupSettings(context.workspace);
        const own = new Set(await repository.groupsOf(context.workspace, context.actor.id));
        return filtered.filter(entry => !entry.policyOnly && (settings.get(entry.id)?.discoverable !== false || own.has(entry.id)))
          .map(({ ruleExpression, membershipLockSettings, ...entry }) => entry);
      }
      return Promise.all(filtered.map((entry) => enrichGroup(context.workspace, entry)));
    }),
    capability<{ id?: string; name: string; email?: string; description?: string; policyOnly?: boolean }>({
      ...command, ...admin, id: "organization.group.save", acts: [{ act: "edit", resource: "organization.group" }], idempotent: true,
      description: "Makes a group, or changes the name, address or description of one when its id is given. Automatic department groups cannot be edited manually.",
      input: { type: "object", required: ["name"], additionalProperties: false, properties: { policyOnly: { type: "boolean" }, id: groupId, name: { type: "string" }, email: { type: "string" }, description: { type: "string" } } },
      output: groupSchema,
    }, async ({ id, name, email, description, policyOnly }, context) => {
      check.administering(context);
      const existing = id ? await group(context, id) : undefined;
      if (existing?.kind === "department") {
        throw new WorkspaceError("forbidden", "Department groups are managed automatically from the department tree and cannot be edited manually.");
      }
      if (email && !EMAIL.test(email.trim())) throw new WorkspaceError("invalid_input", "A group's address has to be an email address.");
      const normalizedEmail = email?.trim().toLowerCase() || undefined;
      if (existing && policyOnly !== undefined && policyOnly !== Boolean(existing.policyOnly)) {
        throw new WorkspaceError("invalid_input", "Existing groups keep their original purpose.");
      }
      if ((policyOnly || existing?.policyOnly) && normalizedEmail) throw new WorkspaceError("invalid_input", "Policy groups have no mail address.");
      if (normalizedEmail) {
        const taken = await repository.groupByEmail(context.workspace, normalizedEmail);
        if (taken && taken.id !== existing?.id) {
          throw new WorkspaceError("conflict", "Another group in this organization already uses that email address.");
        }
      }
      const saved = {
        id: existing?.id ?? randomUUID(), workspace: context.workspace, name: named(name), createdAt: existing?.createdAt ?? Date.now(),
        ...(normalizedEmail ? { email: normalizedEmail } : {}), ...(description?.trim() ? { description: description.trim() } : {}),
        ...(existing?.kind ? { kind: existing.kind } : {}),
        ...(policyOnly || existing?.policyOnly ? { policyOnly: true } : {}),
      };
      await repository.putGroup(saved);
      await options.events?.publish(context, groupBusinessEvents.directoryChanged.type, { groupId: saved.id }, { subject: saved.id });
      noteAudit(context, {
        service: "organization",
        resource: { workspace: context.workspace, type: "organization.group", id: saved.id },
        groupChange: { groupId: saved.id, groupName: saved.name, action: existing ? "update" : "create" },
      });
      return enrichGroup(context.workspace, await repository.group(context.workspace, saved.id));
    }),
    capability<{ id: string }>({
      ...command, ...admin, id: "organization.group.delete", idempotent: true, effect: "destructive",
      acts: [{ act: "delete", resource: "organization.group" }],
      description: "Deletes a group. Its members stay members of the organization; what was shared with the group is no longer theirs through it. Automatic department groups cannot be deleted manually.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: groupId } },
      output: { type: "object", required: ["removed"], properties: { removed: { type: "string" } } },
    }, async ({ id }, context) => {
      check.administering(context);
      // Group membership is part of the authorization a file transaction reads.
      await repository.atomically(async (store) => {
        const existing = await group(context, id, store);
        if (existing.kind === "department") {
          throw new WorkspaceError("forbidden", "Department groups are managed automatically from the department tree and cannot be edited manually.");
        }
        const locks = await transitiveGroupExceptions(context.workspace, id, store);
        if (locks.length > 0 && !(await check.isFullAdmin(context, store))) {
          throw new WorkspaceError(
            "forbidden",
            `This group carries IT policy exceptions (${locks.join(", ")}) and can only be deleted by an unrestricted organization administrator.`,
          );
        }
        await assertCanModifyRoleAssignedGroup(store, context, id, options.adminPrivileges);
        await store.removeGroup(context.workspace, id);
        await options.events?.publish(context, groupBusinessEvents.directoryChanged.type, { groupId: id }, { subject: id });
        await syncDynamicGroups(store, context.workspace);
      });
      noteAudit(context, {
        service: "organization",
        resource: { workspace: context.workspace, type: "organization.group", id },
        groupChange: { groupId: id, action: "delete" },
      });
      options.adminPrivileges?.invalidate(context.workspace);
      return { removed: id };
    }),
    capability<{ id: string }>({
      ...query, ...directory, id: "organization.group.members", acts: [{ act: "read", resource: "organization.group" }],
      description: "The direct members of a group, by the id organization.group.list gives: the people and the groups it holds, without the members of those groups. Where the organization shows a group's members only to the people in it, anyone else but the organization's administrators is refused.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: groupId } },
      output: { type: "array", items: groupMemberSchema },
    }, async ({ id }, context) => {
      check.member(context);
      const found = await group(context, id);
      if (found.kind === "department" && found.departmentId) {
        const allDepts = await repository.departments(context.workspace, { includeArchived: true });
        const visible = await visibleDepartmentIdsFor(repository, options.configuration, context, allDepts);
        if (visible && !visible.has(found.departmentId)) {
          throw new WorkspaceError("not_found", "There is no such group in this organization.");
        }
      }
      if (!await (await sightOfGroups(context)).members(id)) throw new WorkspaceError("forbidden", "This organization shows a group's members only to the people in it and to organization administrators.");
      return repository.groupMembers(context.workspace, id);
    }),
    capability<{ id: string; kind: "user" | "group"; member: string }>({
      ...command, ...admin, id: "organization.group.add", idempotent: true,
      acts: [{ act: "add_member", resource: "organization.group", reaches: ["people"] }],
      description: "Adds a member of the organization, or another group, to a group. A group cannot come to hold itself. Automatic department groups cannot be edited manually, and groups carrying IT policy exceptions are membership-locked to IT administrators (DEP-017, DEP-022).",
      input: { type: "object", required: ["id", "kind", "member"], additionalProperties: false, properties: { id: groupId, kind: { enum: ["user", "group"] }, member: { type: "string", description: "The user id or the group id." } } },
      output: { type: "array", items: groupMemberSchema },
    }, async ({ id, kind, member }, context) => {
      check.member(context);
      if (!isOrgAdmin(context)) {
        const existing = await repository.group(context.workspace, id);
        if (existing?.kind === "department") {
          throw new WorkspaceError("forbidden", "Department groups are managed automatically from the department tree and cannot be edited manually.");
        }
        if (existing?.kind === "dynamic") {
          throw new WorkspaceError("conflict", "Dynamic group membership is computed automatically from its rule and cannot be edited manually.");
        }
        if (existing) {
          const locks = await transitiveGroupExceptions(context.workspace, id);
          if (locks.length > 0) {
            throw new WorkspaceError("forbidden", `This group's membership is locked to IT administrators because it carries policy exceptions.`);
          }
        }
        check.administering(context);
      }
      return repository.atomically(async (store) => {
        const existing = await group(context, id, store);
        if (existing.kind === "department") {
          throw new WorkspaceError("forbidden", "Department groups are managed automatically from the department tree and cannot be edited manually.");
        }
        if (existing.kind === "dynamic") {
          throw new WorkspaceError("conflict", "Dynamic group membership is computed automatically from its rule and cannot be edited manually.");
        }
        await assertCanModifyRoleAssignedGroup(store, context, id, options.adminPrivileges);
        if (kind === "user" && !await store.member(context.workspace, member)) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
        if (kind === "group") {
          const child = await group(context, member, store);
          if (child.policyOnly && !existing.policyOnly) throw new WorkspaceError("invalid_input", "Policy groups cannot be nested in collaboration groups.");
          if (member === id || (await store.groupsHolding(context.workspace, id)).includes(member)) throw new WorkspaceError("conflict", "A group cannot hold a group that holds it.");
          await assertNoGroupNestingDynamicCycle(store, context.workspace, id, member);
          if (await isGroupReferencedByDynamicRule(store, context.workspace, id)) {
            const openGroup = await findSelfJoinGroupInSubtree(store, context.workspace, member);
            if (openGroup) {
              throw new WorkspaceError("conflict", `Cannot nest group "${openGroup.name}" (joinPolicy: ${openGroup.joinPolicy}) inside a group referenced by a dynamic group's memberOf rule.`);
            }
          }
          const roleLocked = await transitiveAdminAssignmentsForGroup(store, context.workspace, id);
          if (roleLocked.length > 0) {
            const ineligible = await groupTreeAdminRoleIneligibility(store, context.workspace, member);
            if (ineligible === "automatic_group") {
              throw new WorkspaceError("conflict", "Cannot nest an automatic or non-standard group (such as a department or dynamic group) inside a group holding administrator role assignments.");
            }
            if (ineligible === "self_join") {
              throw new WorkspaceError("conflict", "Cannot nest a group that allows self-joining or join requests inside a group holding administrator role assignments.");
            }
          }
        }
        await store.addGroupMember(context.workspace, id, kind, member);
        await options.events?.publish(context, groupBusinessEvents.groupMemberChanged.type,
          { groupId: id, action: "added", kind, memberId: member }, { subject: id });
        await syncDynamicGroups(store, context.workspace);
        noteAudit(context, {
          service: "organization",
          resource: { workspace: context.workspace, type: "organization.group", id },
          groupChange: { groupId: id, groupName: existing.name, action: kind === "group" ? "nesting_add" : "member_add", memberId: member, memberKind: kind },
        });
        return store.groupMembers(context.workspace, id);
      }).then((members) => {
        options.adminPrivileges?.invalidate(context.workspace);
        return members;
      });
    }, { explainAdminRefusal: explainGroupMembershipRefusal }),
    capability<{ id: string; kind: "user" | "group"; member: string }>({
      ...command, ...admin, id: "organization.group.remove", idempotent: true,
      acts: [{ act: "remove_member", resource: "organization.group" }],
      description: "Takes a person or a group out of a group, named by their kind and id. Answers with the group's direct members afterwards, as organization.group.members does. Automatic department and dynamic groups cannot be edited manually, and groups carrying IT policy exceptions are membership-locked to IT administrators (DEP-017, DEP-022).",
      input: { type: "object", required: ["id", "kind", "member"], additionalProperties: false, properties: { id: groupId, kind: { enum: ["user", "group"] }, member: { type: "string" } } },
      output: { type: "array", items: groupMemberSchema },
    }, async ({ id, kind, member }, context) => {
      check.member(context);
      if (!isOrgAdmin(context)) {
        const existing = await repository.group(context.workspace, id);
        if (existing?.kind === "department") {
          throw new WorkspaceError("forbidden", "Department groups are managed automatically from the department tree and cannot be edited manually.");
        }
        if (existing?.kind === "dynamic") {
          throw new WorkspaceError("conflict", "Dynamic group membership is computed automatically from its rule and cannot be edited manually.");
        }
        if (existing) {
          const locks = await transitiveGroupExceptions(context.workspace, id);
          if (locks.length > 0) {
            throw new WorkspaceError("forbidden", `This group's membership is locked to IT administrators because it carries policy exceptions.`);
          }
        }
        check.administering(context);
      }
      return repository.atomically(async (store) => {
        const existing = await group(context, id, store);
        if (existing.kind === "department") {
          throw new WorkspaceError("forbidden", "Department groups are managed automatically from the department tree and cannot be edited manually.");
        }
        if (existing.kind === "dynamic") {
          throw new WorkspaceError("conflict", "Dynamic group membership is computed automatically from its rule and cannot be edited manually.");
        }
        await assertCanModifyRoleAssignedGroup(store, context, id, options.adminPrivileges);
        if (kind === "user" && await store.groupMemberRole(context.workspace, id, member) === "owner") {
          await requireGroupHandover(store, context.workspace, member, id);
        }
        await store.removeGroupMember(context.workspace, id, kind, member);
        await options.events?.publish(context, groupBusinessEvents.groupMemberChanged.type,
          { groupId: id, action: "removed", kind, memberId: member }, { subject: id });
        await syncDynamicGroups(store, context.workspace);
        noteAudit(context, {
          service: "organization",
          resource: { workspace: context.workspace, type: "organization.group", id },
          groupChange: { groupId: id, groupName: existing.name, action: kind === "group" ? "nesting_remove" : "member_remove", memberId: member, memberKind: kind },
        });
        return store.groupMembers(context.workspace, id);
      }).then((members) => {
        options.adminPrivileges?.invalidate(context.workspace);
        return members;
      });
    }, { explainAdminRefusal: explainGroupMembershipRefusal }),
  ];
}

export const organization: ServerModule = {
  manifest: {
    id: "organization", version: "0.1.0", platform: PLATFORM_API, essential: true, requires: [ORGANIZATION_REPOSITORY], provides: [MEMBERSHIPS, SCIM_DIRECTORY, DIRECTORY, ADDRESS_BOOK_DIRECTORY, TRUSTED_DOMAINS, ORGANIZATION_ROLES, MINIMUM_GROUP_SIZE],
    setup: [starterPackStep],
    configuration: translateSettings([...welcomeSettings, ...trustedDomainSettings, ...departmentSettings, ...groupBusinessSettings, ...seatSettings, ...directoryAdminSettings, ...privacySettings, ...departedSettings], { "zh-CN": settingsZhCN }),
    privileges: [
      // BP51's nine department-scopable privileges join the privilege catalog under organization (ROL-BP-001).
      {
        id: "people.manage",
        name: "People & member management",
        description: "Updates member profiles, manages member roles/suspension/removal/offboarding/rehire/erasure, imports members by CSV, and manages invitations (org-wide or scoped to departments).",
        acts: ["edit", "change_role", "remove_member", "restore", "delete", "import", "send_invitation", "read", "revoke"],
        resourceKinds: ["organization.member", "organization.invitation"],
        departmentScopable: true,
      },
      {
        id: "departments.manage",
        name: "Department tree management",
        description: "Creates, renames, moves, archives, and imports departments and manages department Chat space bindings.",
        acts: ["create", "edit", "move", "disable", "import"],
        resourceKinds: ["organization.department"],
        departmentScopable: true,
      },
      {
        id: "departments.membership",
        name: "Department membership assignment",
        description: "Assigns and updates primary and secondary department memberships for people within scope.",
        acts: ["edit"],
        resourceKinds: ["organization.member"],
        capabilities: ["organization.member.departments.set", "organization.member.import.csv"],
        departmentScopable: true,
      },
      {
        id: "settings.department",
        name: "Unlocked department settings",
        description: "Reads, previews, and changes unlocked department-level configuration settings within assigned departments.",
        acts: ["read", "change"],
        resourceKinds: ["admin.setting", "workspace.setting"],
        settingPrefixes: ["*"],
        capabilities: ["admin.setting.list", "admin.setting.preview", "admin.setting.change", "admin.setting.history"],
        crossModule: true,
        departmentScopable: true,
      },
      {
        id: "reports.read",
        name: "Department audit & reports",
        description: "Reads audit logs and adoption/activity reports scoped to members within assigned departments.",
        acts: ["read", "export"],
        resourceKinds: ["admin.audit", "admin.report"],
        capabilities: ["admin.audit.list", "admin.audit.export", "admin.report.activity", "admin.report.apps", "admin.report.trends"],
        crossModule: true,
        departmentScopable: true,
      },
      {
        id: "groups.department",
        name: "Department groups management",
        description: "Manages department-scoped group settings and memberships where not IT-locked.",
        acts: ["edit", "add_member", "remove_member"],
        resourceKinds: ["organization.group"],
        departmentScopable: true,
      },
      {
        id: "adminscopes.manage",
        name: "Department sub-delegation",
        description: "Assigns and revokes delegated department admin scopes within the caller's own privilege and department ceiling.",
        acts: ["change_role", "revoke"],
        resourceKinds: ["organization.adminscope"],
        departmentScopable: true,
      },
      {
        id: "departments.connections",
        name: "Department data connections",
        description: "Creates, updates, tests, and deletes department data connections and publishes, updates, deletes, and grants department data nodes within assigned departments.",
        acts: ["create", "edit", "delete", "read", "test_connection"],
        resourceKinds: ["automation.dataconnection", "automation.datanode"],
        capabilities: [
          "automation.dataconnection.admin.create",
          "automation.dataconnection.admin.update",
          "automation.dataconnection.admin.delete",
          "automation.dataconnection.test",
          "automation.datanode.admin.list",
          "automation.datanode.create",
          "automation.datanode.update",
          "automation.datanode.delete",
          "automation.datanode.grant.create",
          "automation.datanode.grant.revoke",
          "automation.datanode.grant.list",
        ],
        crossModule: true,
        departmentScopable: true,
      },
      {
        id: "departments.nodeGrants",
        name: "Department data node grants",
        description: "Sub-grants published data nodes to people inside assigned departments within the caller's grant ceiling.",
        acts: ["create", "edit", "delete", "read"],
        resourceKinds: ["automation.datanode"],
        capabilities: ["automation.datanode.admin.list", "automation.datanode.grant.create", "automation.datanode.grant.revoke", "automation.datanode.grant.list"],
        crossModule: true,
        departmentScopable: true,
      },
      {
        id: "organization.directory.manage",
        name: "Organization profile, domains & directory",
        description: "Manages organization settings, workspace starter packs, seat limits, verified domains, custom directory attributes, and directory configuration.",
        acts: ["read", "preview", "create", "edit", "delete", "set_policy", "verify_domain"],
        resourceKinds: ["organization.directory", "organization.domain", "organization.organization"],
        settingPrefixes: ["organization.directory", "organization.department", "organization.seat", "organization.welcome", "organization.groups.", "organization.trusted", "organization.departed."],
        departmentScopable: false,
      },
      {
        id: "organization.groups.manage",
        name: "Organization groups & target audiences",
        description: "Creates, edits, deletes, previews, and manages all organization groups (standard and dynamic), memberships, and preset sharing target audiences.",
        acts: ["read", "preview", "create", "edit", "delete", "add_member", "remove_member"],
        resourceKinds: ["organization.group", "organization.audience"],
        departmentScopable: false,
      },
      {
        id: "organization.privacy.manage",
        name: "Organization privacy thresholds",
        description: "Reads and configures organization-wide privacy controls such as minimum group size for people dashboards and reports.",
        acts: ["read", "set_policy"],
        resourceKinds: [ORGANIZATION_PRIVACY_RESOURCE],
        settingPrefixes: ["organization.privacy."],
        departmentScopable: false,
      },
      {
        id: "organization.trusteddomains.manage",
        name: "Trusted partner domains",
        description: "Lists, adds, and removes organization trusted partner domains for external collaboration.",
        acts: ["read", "create", "delete"],
        resourceKinds: ["organization.trusteddomain"],
        departmentScopable: false,
      },
      {
        id: "organization.roles.manage",
        name: "Functional organization roles & SoD",
        description: "Creates and manages functional organization roles, approval limits, department holders, CSV imports, and Separation of Duties conflict rules.",
        acts: ["read", "create", "edit", "delete", "change_role", "revoke"],
        resourceKinds: ["organization.role"],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      { resourceKind: "organization.organization", label: "Organization", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "organization.member", label: "Organization member", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "organization.department", label: "Department", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "organization.adminscope", label: "Delegated department admin scope", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "organization.role", label: "Functional organization role", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "organization.group", label: "Organization group", roles: [{ role: "member", coreRole: "viewer" }, { role: "manager", coreRole: "editor" }, { role: "owner", coreRole: "manager" }] },
      { resourceKind: "organization.audience", label: "Target audience", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "organization.invitation", label: "Organization invitation", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "organization.domain", label: "Verified domain", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "organization.trusteddomain", label: "Trusted partner domain", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "organization.directory", label: "Employee directory", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "organization.privacy", label: "Organization privacy threshold", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
    ],
    optional: [CAPABILITIES, CONFIGURATION, ADMIN_PRIVILEGES, { ...AUTHORIZATION, lookup: "on-use" }, { ...SKILLS, lookup: "on-use" }, { ...DOCUMENTS, lookup: "on-use" }, { ...IDENTITY, lookup: "on-use" }, { ...ACCOUNT_PROVISIONING, lookup: "on-use" }, { ...DEPARTMENT_CHAT_SPACES, lookup: "on-use" }, { ...RETENTION_PORT, lookup: "on-use" }, SETUP, POSTURE_SIGNALS, REGION_POLICY, EVENTS, AUDIT_LOG, OUTBOUND_MAIL, { ...LOCAL_MAILBOXES, lookup: "on-use" }, LOCALIZATION, TASKS, ACCOUNT_ADDRESSES, SERVER_SKILLS, DATA_EXPORTERS],
    events: [
      ...Object.values(trustedDomainEvents), ...Object.values(departmentEvents), ...Object.values(groupBusinessEvents), ...Object.values(orgRoleEvents), ...Object.values(dynamicGroupEvents), ...Object.values(privacyEvents), ...Object.values(starterPackEvents), ...seatEvents, ...directoryAdminEvents, ...departedEvents, memberCsvImportedEvent, invitationEntered,
      {
        type: "organization.organization.changed", version: 1, resource: "organization.organization",
        description: "The organization's name, business heads, join policy or group visibility changed. Business head assignments are read through the directory.",
        data: {
          type: "object", required: ["fields"],
          properties: {
            fields: { type: "array", items: { enum: ["name", "joinPolicy", "groupMembers", "headIds"] } }, name: { type: "string" },
            joinPolicy: { enum: [...joinPolicies] }, groupMembers: { enum: [...groupMembersVisibilities] },
          },
        },
      },
      {
        type: "organization.member.joined", version: 1, resource: "organization.member",
        description: "Someone became a member of the organization: invited, by a verified domain, as the organization's maker, or because it lets everyone in.",
        data: { type: "object", required: ["userId", "role", "source"], properties: { userId: { type: "string" }, role: { enum: [...workspaceRoles] }, source: { type: "string" } } },
      },
      {
        type: "organization.member.changed", version: 1, resource: "organization.member",
        description: "A member's role, state, reading, department assignments or profile fields (title, manager, employeeId, costCenter) changed, or they were removed (`removed`).",
        data: {
          type: "object", required: ["userId"],
          properties: {
            userId: { type: "string" }, role: { enum: [...workspaceRoles] }, state: { enum: [...membershipStates] }, removed: { type: "boolean" },
            reading: { type: "string", description: "The member's reading after the change, empty when it was removed." },
            primaryDepartmentId: { type: ["string", "null"], description: "The member's primary department id after the change, or null when unassigned." },
            previousPrimaryDepartmentId: { type: ["string", "null"], description: "The member's previous primary department id, or null." },
            secondaryDepartmentIds: { type: "array", items: { type: "string" }, description: "The member's secondary department ids after the change." },
            previousSecondaryDepartmentIds: { type: "array", items: { type: "string" }, description: "The member's previous secondary department ids." },
            managerId: { type: ["string", "null"], description: "The member's manager user id after the change, or null when cleared." },
            title: { type: ["string", "null"], description: "The member's job title after the change, or null when cleared." },
            employeeId: { type: ["string", "null"], description: "The member's employee identifier after the change, or null when cleared." },
            costCenter: { type: ["string", "null"], description: "The member's cost center after the change, or null when cleared." },
          },
        },
      },
    ],
  },
  start(context, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("organization", new URL("../skills/", import.meta.url));
    const repository = services.get(ORGANIZATION_REPOSITORY);
    const page = context.config.url && URL.canParse(context.config.url) ? new URL(context.config.url).origin : undefined;
    const events = services.find(EVENTS);
    const duties: MemberDuties[] = [];
    const news: MemberNews = async (context, type, data) => {
      // Console, SCIM and CSV changes all publish from inside the membership transaction.
      if (type === "organization.member.changed" && typeof data.userId === "string") {
        const reason = data.removed || data.role === "guest" ? "leaving" : data.state === "suspended" ? "suspended" : undefined;
        if (reason) for (const provider of duties) await provider.release(context, data.userId, reason);
      }
      await events?.publish(context, type, data, { subject: String(data.userId) });
    };
    const mayOpen = invitationDestinations(services.find(CAPABILITIES), () => services.find(DOCUMENTS));
    const stillReads = partnerAccess(() => services.find(DOCUMENTS), () => services.find(AUTHORIZATION), async workspace =>
      await services.find(CONFIGURATION)?.value<string[]>("workspace.servicesOff", { organization: workspace }) ?? []);
    const configuration = services.find(CONFIGURATION);
    const mail = services.find(OUTBOUND_MAIL);
    const chatSpaces = () => services.find(DEPARTMENT_CHAT_SPACES);
    const log = (error: unknown) => context.app.log.error(error);
    const departments = createDepartments({ repository, configuration, events, audit: services.find(AUDIT_LOG), memberNews: news, chatSpaces, provisioning: () => services.find(ACCOUNT_PROVISIONING), log });
    const seatManagement = createSeatManagement({ repository, configuration, events });
    const directoryAdmin = createDirectoryAdmin({ repository, configuration, events, memberNews: news });
    let trusted: ReturnType<typeof createTrustedDomains> | undefined;
    const memberships = membershipsOf(repository, news, () => services.find(ACCOUNT_ADDRESSES), mayOpen, stillReads, () => trusted?.port, () => seatManagement);
    trusted = createTrustedDomains({ repository, configuration, memberships, events });
    const adminPrivileges = services.find(ADMIN_PRIVILEGES);
    const departed = createDepartedMembers({
      duties,
      repository,
      configuration,
      events,
      seats: seatManagement,
      provisioning: () => services.find(ACCOUNT_PROVISIONING),
      retention: () => services.find(RETENTION_PORT),
      chatSpaces,
      adminPrivileges,
      log,
    });
    const groupsBusiness = createGroupsBusiness({
      repository, configuration, events, mail, adminPrivileges,
      localMailboxes: workspace => services.find(LOCAL_MAILBOXES)?.(workspace),
    });
    const region = services.find(REGION_POLICY);
    region?.declareProviders("organization", async () => [{
      id: "organization.groups",
      name: "Groups and directory store",
      kind: "database",
      region: region.homeRegion?.() ?? "local-primary",
      stores: true,
      processes: false,
      private: true,
    }]);
    services.provide(MEMBERSHIPS, {
      registerDuties(provider) { duties.push(provider); },
      ...memberships,
      memberDisplay: departed.memberDisplay,
      memberLabels: departed.memberLabels,
      memberIds: async (workspace) => (await repository.members(workspace)).map((entry) => entry.userId),
      managerOf: async (workspace, userId) => {
        const member = await repository.member(workspace, userId);
        if (!member?.managerId) return undefined;
        const manager = await repository.member(workspace, member.managerId);
        return manager && manager.state === "active" ? manager.userId : undefined;
      },
      organizationHeadsOf: workspace => repository.organizationHeads(workspace),
      departmentHeadsOf: async (workspace, departmentId) => {
        const heads = await repository.departmentHeads(workspace, departmentId);
        if (!heads.length) return [];
        const roles = await memberships.roles!(workspace, heads.map((h) => h.memberId));
        return heads
          .sort((a, b) => a.sortOrder - b.sortOrder)
          .map((h) => h.memberId)
          .filter((id) => roles.has(id) && roles.get(id) !== "guest");
      },
      departmentAdminUsers: async (workspace, departmentId) => {
        const targetDept = await repository.department(workspace, departmentId);
        if (!targetDept || targetDept.state !== "active") return [];
        const heads = await repository.departmentHeads(workspace, departmentId);
        const orderedHeadIds = heads.sort((a, b) => a.sortOrder - b.sortOrder).map((h) => h.memberId);
        const activeDepartments = await repository.departments(workspace, { includeArchived: false });
        const departmentsById = new Map(activeDepartments.map((d) => [d.id, d]));
        const scopedUsers = new Set<string>();
        const scopedGroups = new Set<string>();
        for (const scope of await departmentAdminScopes(repository, workspace)) {
          // A scoped specialist (e.g. a service account maintainer) cannot approve department Drive access.
          if (!scope.privileges.includes("departments.manage")) continue;
          if (!scope.scopes.some((target) => targetCoversDepartment(target, targetDept, departmentsById))) continue;
          if (scope.principalKind === "user") scopedUsers.add(scope.principalId);
          else if (scope.principalKind === "group") scopedGroups.add(scope.principalId);
        }
        for (const groupId of scopedGroups) {
          for (const memberId of await groupsBusiness.groupMemberUsers(workspace, groupId)) {
            scopedUsers.add(memberId);
          }
        }
        const candidateIds = [...new Set([...orderedHeadIds, ...scopedUsers])];
        if (!candidateIds.length) return [];
        const activeRoles = await memberships.roles!(workspace, candidateIds);
        return candidateIds.filter(id => activeRoles.has(id) && activeRoles.get(id) !== "guest");
      },
      admitGuest: async (workspace, userId) => {
        await repository.atomically(async (store) => {
          const existing = await store.member(workspace, userId);
          if (existing) {
            if (existing.state === "suspended" || existing.state === "departed") {
              throw new WorkspaceError("forbidden", "That person is not active in this organization.");
            }
            return;
          }
          await store.putMember(workspace, userId, "guest", "active", "access_request", Date.now());
        });
      },
      reportIds: (workspace, manager) => repository.reportIds(workspace, manager),
      memberProfiles: async (workspace, userIds) => {
        const selected = userIds?.length ? [...new Set(userIds)] : undefined;
        const [allMembers, allDepts] = await Promise.all([
          repository.members(workspace, selected),
          repository.allMemberDepartments(workspace, selected),
        ]);
        const map = new Map<string, {
          userId: string;
          name: string;
          email?: string;
          title?: string;
          managerId?: string | null;
          primaryDepartmentId?: string | null;
          costCenter?: string;
          employeeId?: string;
        }>();
        for (const m of allMembers) {
          if (m.state !== "active") continue;
          const depts = allDepts.get(m.userId);
          map.set(m.userId, {
            userId: m.userId,
            name: m.name,
            ...(m.email ? { email: m.email } : {}),
            ...(m.title ? { title: m.title } : {}),
            managerId: m.managerId ?? null,
            primaryDepartmentId: depts?.primaryDepartmentId ?? null,
            ...(m.costCenter ? { costCenter: m.costCenter } : {}),
            ...(m.employeeId ? { employeeId: m.employeeId } : {}),
          });
        }
        return map;
      },
      applyScimEnterpriseUser: (caller, userId, input) => departments.applyScimEnterpriseUser(caller, userId, input),
      canManageGroup: groupsBusiness.canManageGroup,
      async visibleMembershipNames(context, ids) {
        const names = new Map<string, string>();
        for (const group of await visibleDirectoryGroups(repository, context, undefined, ids)) {
          if (await groupsBusiness.canSeeGroupMembers(context, group.id)) names.set(group.id, group.name);
        }
        return names;
      },
      departmentSpaceIds: async workspace => new Set((await repository.departments(workspace, { includeArchived: false }))
        .flatMap(dept => dept.chatSpaceId ? [dept.chatSpaceId] : [])),
      groupMemberUsers: groupsBusiness.groupMemberUsers,
      canSeeGroupMembers: groupsBusiness.canSeeGroupMembers,
      mailGroup: groupsBusiness.mailGroup,
      expandGroupAddresses: groupsBusiness.expandGroupAddresses,
      deliverToGroup: groupsBusiness.deliverToGroup,
      audiencesOf: groupsBusiness.audiencesOf,
      audienceExists: groupsBusiness.audienceExists,
      audienceNames: groupsBusiness.audienceNames,
      audienceMemberUsers: groupsBusiness.audienceMemberUsers,
      groupAllowsSelfJoin: (workspace, groupId) => groupTreeAllowsSelfJoin(repository, workspace, groupId),
      listMembersForReview: async (workspace) => {
        const [allMembers, allDepts, deptMap] = await Promise.all([
          repository.members(workspace),
          repository.departments(workspace, { includeArchived: true }),
          repository.allMemberDepartments(workspace),
        ]);
        const deptById = new Map(allDepts.map((d) => [d.id, d]));
        const displayPathOf = (deptId: string | null | undefined): string | undefined => {
          if (!deptId) return undefined;
          const dept = deptById.get(deptId);
          if (!dept) return undefined;
          return formatDepartmentPath(ancestorIdsOf(dept.path).map((id) => deptById.get(id)?.name ?? id));
        };
        return allMembers.map((m) => {
          const assigned = deptMap.get(m.userId);
          const primaryDepartmentPath = displayPathOf(assigned?.primaryDepartmentId);
          return {
            userId: m.userId,
            name: m.name,
            ...(m.email ? { email: m.email } : {}),
            role: m.role,
            state: m.state,
            primaryDepartmentId: assigned?.primaryDepartmentId ?? null,
            secondaryDepartmentIds: assigned?.secondaryDepartmentIds ?? [],
            ...(primaryDepartmentPath ? { primaryDepartmentPath } : {}),
          };
        });
      },
      listGroupsForReview: async (workspace) => {
        const [allGroups, allEdges] = await Promise.all([
          repository.groups(workspace),
          repository.allGroupMemberEdges(workspace),
        ]);
        const usersByGroup = new Map<string, string[]>();
        const childrenByGroup = new Map<string, string[]>();
        for (const edge of allEdges) {
          if (edge.memberKind === "user") {
            const list = usersByGroup.get(edge.groupId) ?? [];
            list.push(edge.memberId);
            usersByGroup.set(edge.groupId, list);
          } else {
            const list = childrenByGroup.get(edge.groupId) ?? [];
            list.push(edge.memberId);
            childrenByGroup.set(edge.groupId, list);
          }
        }
        return allGroups.map((g) => ({
          id: g.id,
          name: g.name,
          kind: g.kind ?? "standard",
          ...(g.departmentId ? { departmentId: g.departmentId } : {}),
          ...(g.includeDescendants !== undefined ? { includeDescendants: g.includeDescendants } : {}),
          ...(g.ruleExpression ? { ruleExpression: g.ruleExpression } : {}),
          email: g.email, policyOnly: g.policyOnly,
          directUserIds: usersByGroup.get(g.id) ?? [],
          directChildGroupIds: childrenByGroup.get(g.id) ?? [],
        }));
      },
      departmentMemberUserIds: async (workspace, departmentId, includeDescendants = true) => {
        const [members, activeMembers] = await Promise.all([
          repository.departmentMembers(workspace, departmentId, includeDescendants),
          repository.members(workspace),
        ]);
        const activeIds = new Set(activeMembers.filter((m) => m.state === "active" && m.role !== "guest").map((m) => m.userId));
        return [...new Set(members.map((m) => m.memberId).filter((id) => activeIds.has(id)))].sort();
      },
      dynamicGroupReferencedFields: async (workspace) => {
        const refs = await dynamicGroupReferencedAttributes(repository, workspace);
        return { attributes: [...refs.attributes].sort(), customKeys: [...refs.customKeys].sort() };
      },
    });
    services.provide(TRUSTED_DOMAINS, trusted.port);
    services.find(DATA_EXPORTERS)?.register({
      id: "organization",
      name: "Organization",
      description: "Organization profile, members directory, groups, verified domains, trusted partner domains and invitations (excluding invitation link tokens).",
      moduleId: "organization",
      async export(request, writer) {
        const isPersonal = request.scope === "personal";
        const userFilter = request.users ? new Set(request.users) : undefined;
        const [org, allMembers, allGroups, allDomains, allTrusted, allInvitations] = await Promise.all([
          repository.organization(request.workspace),
          repository.members(request.workspace),
          repository.groups(request.workspace),
          isPersonal ? Promise.resolve([]) : repository.domains(request.workspace),
          isPersonal ? Promise.resolve([]) : repository.trustedDomains(request.workspace),
          repository.invitations(request.workspace),
        ]);
        if (org) {
          writer.addJson("organization.json", isPersonal
            ? { id: org.id, name: org.name, createdAt: org.createdAt }
            : { id: org.id, name: org.name, joinPolicy: org.joinPolicy, groupMembers: org.groupMembers, createdAt: org.createdAt });
        }
        const members = allMembers
          .filter((entry) => !userFilter || userFilter.has(entry.userId))
          .map((entry) => ({
            userId: entry.userId, name: entry.name, ...(entry.email ? { email: entry.email } : {}),
            ...(entry.reading ? { reading: entry.reading } : {}), role: entry.role, state: entry.state,
            source: entry.source, joinedAt: entry.joinedAt,
          }));
        writer.addJson("members.json", { workspace: request.workspace, count: members.length, members });

        const groups = await Promise.all(allGroups.map(async (group) => {
          const groupMembers = await repository.groupMembers(request.workspace, group.id);
          const scopedMembers = isPersonal && userFilter
            ? groupMembers.filter((entry) => entry.kind === "user" && userFilter.has(entry.id))
            : groupMembers;
          return {
            id: group.id, name: group.name, ...(group.email ? { email: group.email } : {}),
            ...(group.description ? { description: group.description } : {}), createdAt: group.createdAt,
            members: scopedMembers.map((entry) => ({ kind: entry.kind, id: entry.id, name: entry.name, ...(entry.email ? { email: entry.email } : {}) })),
          };
        }));
        const filteredGroups = userFilter
          ? groups.filter((group) => group.members.some((entry) => entry.kind === "user" && userFilter.has(entry.id)))
          : groups;
        writer.addJson("groups.json", { workspace: request.workspace, count: filteredGroups.length, groups: filteredGroups });

        if (!isPersonal) {
          writer.addJson("domains.json", {
            workspace: request.workspace,
            domains: allDomains.map((entry) => ({
              domain: entry.domain,
              verified: entry.verifiedAt !== undefined,
              ...(entry.verifiedAt !== undefined ? { verifiedAt: entry.verifiedAt } : {}),
              addedAt: entry.addedAt,
            })),
          });
          writer.addJson("trusted-domains.json", {
            workspace: request.workspace,
            domains: allTrusted.map((entry) => ({
              domain: entry.domain, ...(entry.note ? { note: entry.note } : {}), addedBy: entry.addedBy, addedAt: entry.addedAt,
            })),
          });
        }
        const scopedEmails = userFilter
          ? new Set(members.map((entry) => entry.email?.toLowerCase()).filter((email): email is string => Boolean(email)))
          : undefined;
        const filteredInvitations = isPersonal
          ? allInvitations.filter((entry) => scopedEmails!.has(entry.email.toLowerCase()))
          : userFilter
            ? allInvitations.filter((entry) => userFilter.has(entry.invitedBy) || scopedEmails!.has(entry.email.toLowerCase()))
            : allInvitations;
        writer.addJson("invitations.json", {
          workspace: request.workspace,
          invitations: filteredInvitations.map((entry) => ({
            id: entry.id, email: entry.email, role: entry.role, invitedBy: entry.invitedBy,
            createdAt: entry.createdAt, expiresAt: entry.expiresAt,
          })),
        });
      },
    });
    // A member suspended or removed takes the work they left waiting with them (ENT-012): conversions, exports and
    // the rest of their tasks in this organization are cancelled, not left to be refused one by one at their turn.
    const tasks = services.find(TASKS);
    if (tasks) events?.listen((event) => {
      if (event.type === "organization.member.departed") {
        const data = event.data as { userId?: string };
        if (data.userId) void cancelWaiting(tasks, event.workspace, data.userId).catch(() => undefined);
        return;
      }
      if (event.type !== "organization.member.changed") return;
      const data = event.data as { userId?: string; removed?: boolean; state?: string };
      if (data.userId && (data.removed === true || data.state === "suspended" || data.state === "departed")) void cancelWaiting(tasks, event.workspace, data.userId).catch(() => undefined);
    }, ["organization.member.departed", "organization.member.changed"]);
    // The places guests share and the members' agents are other modules'; they register here while they start.
    const places = new Map<string, SharedPlaces>();
    const agents = new Map<string, AgentSource>();
    services.provide(DIRECTORY, {
      registerPlaces(source) { places.set(source.module, source); },
      registerAgents(source) { agents.set(source.module, source); },
    });
    const localization = services.find(LOCALIZATION);
    const directorySources = {
      places: () => [...places.values()], agents: () => [...agents.values()],
      ...(localization ? { timeZone: async (workspace: string, user: string) => (await localization.resolve({ workspace, user })).timeZone } : {}),
      news: (context: ExecutionContext, data: { userId: string; role: string; state: string; reading: string }) => news(context, "organization.member.changed", data),
      canManageMember: async (caller: ExecutionContext, targetUserId: string) => {
        const matched = await matchMemberAdmin(repository, caller.workspace, caller.actor.id, targetUserId, "people.manage");
        if (matched) noteAudit(caller, { adminScope: matched });
        return Boolean(matched);
      },
      visibleDepartments: async (caller: ExecutionContext) => {
        const allDepts = await repository.departments(caller.workspace, { includeArchived: true });
        return visibleDepartmentIdsFor(repository, configuration, caller, allDepts);
      },
      directorySettings: (workspace: string) => directoryAdmin.effectiveSettings(workspace),
      showDepartedAvatar: (workspace: string) => departed.showAvatar(workspace),
      log,
    };
    const directory = directoryCapabilities(repository, directorySources);
    services.provide(ADDRESS_BOOK_DIRECTORY, createAddressBookDirectory({ repository, configuration, sources: directorySources }));
    const organizationNews: OrganizationNews = async (context, data) => { await events?.publish(context, "organization.organization.changed", data, { subject: context.workspace }); };
    // The workspace's own mail is from the organization, at its primary domain: the one it verified first (K3).
    mail?.register?.({
      organizations: {
        async organization(workspace) {
          const found = await repository.organization(workspace);
          if (!found) return undefined;
          const verified = (await repository.domains(workspace)).filter((entry) => entry.verifiedAt !== undefined)
            .sort((left, right) => left.verifiedAt! - right.verifiedAt! || left.domain.localeCompare(right.domain));
          return { name: found.name, domains: verified.map((entry) => entry.domain) };
        },
      },
    });
    // Identity can depend on memberships, so ask only after every module has started.
    const hasAccounts = () => services.find(IDENTITY)?.methods().some(method => method.kind !== "local") ?? false;
    services.provide(SCIM_DIRECTORY, createScimDirectory({ repository, configuration, events, memberNews: news, seats: seatManagement, chatSpaces, adminPrivileges, log }));
    services.find(POSTURE_SIGNALS)?.registerOrganization(async (workspace) => {
      const [org, members, domains, trustedDomainsList] = await Promise.all([
        repository.organization(workspace),
        repository.members(workspace),
        repository.domains(workspace),
        repository.trustedDomains(workspace),
      ]);
      const active = members.filter((entry) => entry.state === "active");
      return {
        activeMembers: active.length,
        activeAdmins: active.filter((entry) => administers(entry.role)).length,
        activeOwners: active.filter((entry) => entry.role === "owner").length,
        verifiedDomains: domains.filter((entry) => entry.verifiedAt !== undefined).length,
        trustedDomainsCount: trustedDomainsList.length,
        joinPolicy: org?.joinPolicy ?? "invitation",
      };
    });
    const welcome = memberIntroduction(configuration, services.find(CAPABILITIES), () => services.find(SKILLS), repository);
    const entered = async (caller: ExecutionContext, receipt: string) => { await events?.publish(caller, invitationEntered.type, { member: caller.actor.id }, { id: receipt, subject: caller.actor.id }); };
    const adminScopes = createAdminScopes({ repository, events, adminPrivileges });
    const orgRoles = createOrganizationRoles({ repository, events });
    services.provide(ORGANIZATION_ROLES, orgRoles.port);
    const dynamicGroups = createDynamicGroups({ repository, configuration, events, adminPrivileges });
    const privacy = createPrivacySettings({ configuration, events, adminPrivileges });
    services.provide(MINIMUM_GROUP_SIZE, privacy.port);
    const starterPacks = createStarterPacks({
      repository,
      registry: () => services.find(CAPABILITIES),
      configuration,
      events,
      setup: () => services.find(SETUP),
      skills: () => services.find(SKILLS),
      log,
    });
    const csvImport = memberCsvImportCapabilities({
      repository, configuration, events, memberNews: news,
      provisioning: () => services.find(ACCOUNT_PROVISIONING),
      seats: seatManagement,
      chatSpaces, adminPrivileges, log,
    });
    const digestTimer = context.config.worker === "off" ? undefined : setInterval(() => {
      void groupsBusiness.sendDigests(Date.now()).catch(log);
    }, 60 * 60_000);
    digestTimer?.unref();
    return { close() { if (digestTimer) clearInterval(digestTimer); }, capabilities: [...organizationCapabilities(repository, { duties, events, news, organizationNews, configuration, page, mail, mayOpen, hasAccounts, entered, welcome, trustedDomains: trusted.port, seats: seatManagement, chatSpaces, adminPrivileges, log }), ...departed.capabilities, ...groupsBusiness.capabilities, ...dynamicGroups.capabilities, ...privacy.capabilities, ...trusted.capabilities, ...departments.capabilities, ...adminScopes.capabilities, ...orgRoles.capabilities, ...seatManagement.capabilities, ...directoryAdmin.capabilities, ...starterPacks.capabilities, ...csvImport, ...directory] };
  },
};
