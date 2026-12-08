import { AsyncLocalStorage } from "node:async_hooks";
import { atLeast, type Action } from "@open-workspace/core/access";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { fileRef, FILE_RESOURCE_TYPE as FILE, isTrashed } from "@open-workspace/core/files";
import { administers } from "@open-workspace/core/organization";
import { deciderKey, REQUEST_RESOURCE, requestSchema } from "@open-workspace/core/request";
import {
  normalizeTeamDriveGovernance, teamDriveEvents, type TeamDriveRole,
} from "@open-workspace/core/team-drives";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Requests } from "@open-workspace/server-core/requests";
import type { TrustedDomains } from "@open-workspace/server-core/trusted-domains";
import { driveIdOf, higherTeamDriveRole, resolveEffectiveDriveRole } from "./access.ts";
import type { Announce } from "./documents.ts";
import type { FilesRepository, StoredTeamDrive } from "./repository.ts";

/*
 * Asking for access to a file, folder, or shared drive (AGP-033, AGP-AT-05, Wave 4B):
 *
 * - Personal files/folders route strictly to their owner (N=1), escalating to organization administrators
 *   only when the owner left or nobody decides within the request's life.
 * - Shared Drives and files/folders inside them route by the drive's governance `accessApproval` policy
 *   (`drive_managers`, `department_heads`, `designated`, `org_admins`) with N-approver quorum (`1..20`).
 *   When `N > 1`, administrator fallback escalation is disabled so a single admin cannot bypass the quorum.
 * - Approving a Shared Drive root request atomically adds the requester to `team_drive_members`, automatically
 *   granting access to every file and folder inside the drive.
 * - Approving a single file/sub-folder inside a Shared Drive grants access ONLY on that resource and NEVER
 *   adds the requester to `team_drive_members` (strict no-upward-leakage guarantee).
 * - Cross-organization requests (`targetWorkspace !== context.workspace`) enforce sensitivity labels
 *   (`noExternalSharing`), `trustedDomains`, `allowGuests`, and `allowCrossOrganizationRequests`, admitting
 *   the requester as a scoped guest in `targetWorkspace` on final approval before granting ONLY the approved resource.
 */

/** The type of the deciders who manage a shared drive: `managers:drive.drive:<id>`. */
export const DRIVE_MANAGERS = "drive.drive";

/** The type of the governance approvers of a shared drive: `managers:drive.governance:<driveId>:<access|publish>`. */
export const DRIVE_GOVERNANCE = "drive.governance";

/** The roles that can be asked for. Managing a file is given by its managers on their own initiative, never asked for. */
export const askableRoles = ["viewer", "commenter", "editor"] as const;
type Askable = (typeof askableRoles)[number];
const actionOf: Record<Askable, Action> = { viewer: "read", commenter: "comment", editor: "edit" };
const teamDriveRoleFor: Record<Askable, TeamDriveRole> = { viewer: "viewer", commenter: "commenter", editor: "contributor" };
/** The role that gives an action, for the actions a role up to editor gives. */
const roleFor = (action: string): Askable | undefined => action === "read" ? "viewer" : action === "comment" ? "commenter"
  : action === "edit" || action === "create_child" ? "editor" : undefined;

export interface DriveRequestOptions {
  repository: FilesRepository;
  authorization: Authorization;
  requests: Requests;
  memberships?: Memberships;
  announce?: Announce;
  trustedDomains?: TrustedDomains;
}

interface DriveAccessPayload {
  role: Askable;
  isDriveRoot?: boolean;
  crossOrganization?: boolean;
  sourceWorkspace?: string;
}

function parseGovernanceKey(key: string): { driveId: string; mode: "access" | "publish" } | undefined {
  if (key.endsWith(":access")) {
    const driveId = key.slice(0, -":access".length);
    return driveId ? { driveId, mode: "access" } : undefined;
  }
  if (key.endsWith(":publish")) {
    const driveId = key.slice(0, -":publish".length);
    return driveId ? { driveId, mode: "publish" } : undefined;
  }
  return undefined;
}

async function activeMemberIds(
  memberships: Memberships | undefined,
  workspace: string,
  candidates: readonly string[],
  allowGuests: boolean,
): Promise<string[]> {
  const unique = [...new Set(candidates.filter((id) => typeof id === "string" && id.trim().length > 0))];
  if (!unique.length || !memberships) return unique;
  if (memberships.roles) {
    const roles = await memberships.roles(workspace, unique);
    return unique.filter((uid) => {
      const role = roles.get(uid);
      return Boolean(role && (allowGuests || role !== "guest"));
    });
  }
  if (memberships.membership) {
    const out: string[] = [];
    for (const uid of unique) {
      const member = await memberships.membership(workspace, uid);
      if (member && member.state === "active" && (allowGuests || member.role !== "guest")) out.push(uid);
    }
    return out;
  }
  const out: string[] = [];
  for (const uid of unique) {
    const org = (await memberships.of(uid)).find((entry) => entry.id === workspace);
    if (org && (allowGuests || org.role !== "guest")) out.push(uid);
  }
  return out;
}

async function resolveDriveManagerUsers(
  repository: FilesRepository,
  memberships: Memberships | undefined,
  workspace: string,
  drive: StoredTeamDrive,
): Promise<string[]> {
  const managers = (await repository.teamDriveMembers(workspace, drive.id))
    .filter((member) => member.role === "manager" && member.kind !== "service")
    .map((member) => member.userId);
  return activeMemberIds(memberships, workspace, managers, drive.settings.allowGuests);
}

/**
 * Resolves the current active eligible approver user IDs for a Shared Drive's `access` or `publish` approval policy.
 * Shared by `requests.ts` (`drive.governance` ManagersProvider & `withDecision`) and `publish.ts`.
 */
export async function resolveDriveApproverPool(
  repository: FilesRepository,
  memberships: Memberships | undefined,
  workspace: string,
  driveId: string,
  mode: "access" | "publish",
  preloadedDrive?: StoredTeamDrive,
): Promise<string[]> {
  const drive = preloadedDrive ?? (await repository.teamDrives(workspace, "")).find((entry) => entry.id === driveId);
  if (!drive || drive.trashedAt !== undefined) return [];
  const governance = normalizeTeamDriveGovernance(drive.governance);
  const policy = mode === "access" ? governance.accessApproval : governance.publishApproval;

  if (policy.approverSource === "drive_managers") {
    return resolveDriveManagerUsers(repository, memberships, workspace, drive);
  }
  if (policy.approverSource === "department_heads") {
    const departmentId = policy.departmentId ?? governance.ownerDepartmentId ?? undefined;
    if (departmentId) {
      let candidates: string[] = [];
      if (memberships?.departmentAdminUsers) {
        candidates = await memberships.departmentAdminUsers(workspace, departmentId).catch(() => []);
      }
      if (!candidates.length && memberships?.departmentHeadsOf) {
        candidates = await memberships.departmentHeadsOf(workspace, departmentId).catch(() => []);
      }
      const active = await activeMemberIds(memberships, workspace, candidates, false);
      if (active.length) return active;
    }
    return resolveDriveManagerUsers(repository, memberships, workspace, drive);
  }
  if (policy.approverSource === "designated") {
    return activeMemberIds(memberships, workspace, policy.approverUserIds, false);
  }
  if (policy.approverSource === "org_admins") {
    const admins = memberships?.administrators ? await memberships.administrators(workspace).catch(() => []) : [];
    return [...new Set(admins.filter((id) => typeof id === "string" && id.trim().length > 0))];
  }
  return [];
}

async function hasNoExternalSharingLabel(repository: FilesRepository, workspace: string, fileId: string): Promise<boolean> {
  const [definitions, attached] = await Promise.all([
    repository.labelDefinitions(workspace, false),
    repository.fileLabels(workspace, fileId),
  ]);
  if (!definitions.length || !attached.length) return false;
  const blocked = new Set(definitions.filter((def) => def.rules?.noExternalSharing).map((def) => def.id));
  return attached.some((label) => blocked.has(label.labelId));
}

async function isCrossDepartmentMember(
  memberships: Memberships | undefined,
  workspace: string,
  userId: string,
  ownerDepartmentId: string | null | undefined,
): Promise<boolean> {
  if (!ownerDepartmentId || !memberships?.departmentChain) return false;
  const chain: string[] = await memberships.departmentChain(workspace, { user: userId }).catch(() => [] as string[]);
  return !chain.includes(ownerDepartmentId);
}

export function driveAccessRequests(options: DriveRequestOptions): Capability[] {
  const { repository, authorization, requests, memberships, announce } = options;
  /** Per-call cross-organization request metadata bound strictly to the synthetic target-workspace context. */
  const crossOrgMeta = new WeakMap<ExecutionContext, { sourceWorkspace: string }>();

  /** The caller as the person or service account they are, without the agent or app the call came through: whose access is asked for. */
  const themselves = (context: ExecutionContext): ExecutionContext => {
    const { delegation: _delegation, ...rest } = context;
    const { agent: _agent, ...actor } = context.actor;
    return { ...rest, actor };
  };
  const may = async (context: ExecutionContext, id: string, action: string) => {
    try {
      await authorization.check(themselves(context), fileRef(context.workspace, id), action as Action);
      return true;
    } catch (error) {
      if (isWorkspaceError(error) && (error.code === "forbidden" || error.code === "not_found")) return false;
      throw error;
    }
  };

  async function checkCrossOrgTrustedDomains(targetWorkspace: string, sourceWorkspace: string | undefined, userId: string) {
    const domains = options.trustedDomains;
    if (!domains) return;
    await domains.checkUser(targetWorkspace, userId, "share");
    if (sourceWorkspace && memberships) {
      const people = await memberships.people(sourceWorkspace, [userId]).catch(() => []);
      const email = people[0]?.email;
      if (email) await domains.checkAddress(targetWorkspace, email, "share");
    }
  }

  const managedDrives = async (context: ExecutionContext) => (await repository.teamDrives(context.workspace, context.actor.id))
    .filter((drive) => drive.role === "manager" && !drive.removed && drive.trashedAt === undefined).map((drive) => drive.id);

  requests.registerManagers({
    type: DRIVE_MANAGERS,
    managedBy: managedDrives,
    async people(workspace, id) {
      return (await repository.teamDriveMembers(workspace, id))
        .filter((member) => member.role === "manager" && member.kind !== "service")
        .map((member) => member.userId);
    },
  });

  requests.registerManagers({
    type: DRIVE_GOVERNANCE,
    async managedBy(context) {
      if (context.actor.kind !== "person") return [];
      const drives = await repository.teamDrives(context.workspace, context.actor.id);
      const keys: string[] = [];
      for (const drive of drives) {
        if (drive.trashedAt !== undefined) continue;
        const [accessPool, publishPool] = await Promise.all([
          resolveDriveApproverPool(repository, memberships, context.workspace, drive.id, "access", drive),
          resolveDriveApproverPool(repository, memberships, context.workspace, drive.id, "publish", drive),
        ]);
        if (accessPool.includes(context.actor.id)) keys.push(`${drive.id}:access`);
        if (publishPool.includes(context.actor.id)) keys.push(`${drive.id}:publish`);
      }
      return keys;
    },
    async people(workspace, key) {
      const parsed = parseGovernanceKey(key);
      if (!parsed) return [];
      return resolveDriveApproverPool(repository, memberships, workspace, parsed.driveId, parsed.mode);
    },
  });

  const driveChanges = new AsyncLocalStorage<FilesRepository>();
  const currentStore = () => driveChanges.getStore() ?? repository;

  const checkCrossOrgPolicy = async (
    store: FilesRepository,
    workspace: string,
    fileId: string,
    driveId: string | undefined,
    askerId: string,
    askerKind: string,
    sourceWorkspace: string | undefined,
  ) => {
    if (askerKind !== "person") throw new WorkspaceError("precondition_failed", "Only a person may receive cross-organization guest access.");
    if (await hasNoExternalSharingLabel(store, workspace, fileId)) {
      throw new WorkspaceError("forbidden", "This file's sensitivity label prohibits sharing outside the organization.");
    }
    if (memberships?.membership) {
      const existing = await memberships.membership(workspace, askerId);
      if (existing?.state === "suspended") {
        throw new WorkspaceError("precondition_failed", "The requester is suspended in this organization.");
      }
    }
    await checkCrossOrgTrustedDomains(workspace, sourceWorkspace, askerId);
    if (driveId) {
      const drive = (await store.teamDrives(workspace, askerId)).find((entry) => entry.id === driveId);
      if (!drive || drive.removed || drive.trashedAt !== undefined) {
        throw new WorkspaceError("precondition_failed", "The shared drive is no longer available.");
      }
      const governance = normalizeTeamDriveGovernance(drive.governance);
      if (!drive.settings.allowGuests || !governance.accessApproval.allowCrossOrganizationRequests) {
        throw new WorkspaceError("forbidden", "The shared drive does not allow cross-organization guest access.");
      }
    }
  };

  const assertDeciderAllowed = async (
    store: FilesRepository,
    request: Parameters<NonNullable<Parameters<Requests["registerAccess"]>[0]["withDecision"]>>[0],
    context: ExecutionContext,
    decision: "approve" | "decline",
  ) => {
    const deciders = request.route[request.stage] ?? [];
    const role = memberships?.roles ? (await memberships.roles(context.workspace, [context.actor.id])).get(context.actor.id) : context.role;
    const administrator = role && deciders.includes(deciderKey({ kind: "administrators" })) && administers(role);
    if (administrator && decision === "decline") return undefined;
    const catalog = await store.catalog(context.workspace);
    const file = catalog.find((entry) => entry.id === request.resource!.id);
    if (decision === "approve" && (!file || file.source || isTrashed(catalog, file))) {
      throw new WorkspaceError("precondition_failed", "The file is no longer available to share.");
    }
    if (administrator) return file ? { catalog, file } : undefined;
    if ((!memberships?.roles || role) && file) {
      const drive = driveIdOf(catalog, file.id);
      if (!drive && file.owner === context.actor.id && deciders.includes(deciderKey({ kind: "person", id: file.owner }))) return { catalog, file };
      if (drive && deciders.includes(deciderKey({ kind: "managers", type: DRIVE_MANAGERS, id: drive }))) {
        const drives = await store.teamDrives(context.workspace, context.actor.id);
        if (drives.some((entry) => entry.id === drive && entry.role === "manager" && !entry.removed && entry.trashedAt === undefined)) {
          return { catalog, file };
        }
      }
      if (drive && deciders.includes(deciderKey({ kind: "managers", type: DRIVE_GOVERNANCE, id: `${drive}:access` }))) {
        const eligible = await resolveDriveApproverPool(store, memberships, context.workspace, drive, "access");
        if (eligible.includes(context.actor.id)) return { catalog, file };
      }
    }
    throw new WorkspaceError("not_found", "There is no such request of yours, or to decide.");
  };

  requests.registerAccess({
    type: FILE,
    async route(context, resource, action) {
      const role = roleFor(action);
      if (!role) return undefined;
      const crossOrg = crossOrgMeta.get(context);
      const catalog = await repository.catalog(context.workspace);
      const file = catalog.find((entry) => entry.id === resource.id);
      // A file that is gone, in Trash or kept elsewhere takes no grant; one the caller may use already needs none.
      if (!file || file.source || isTrashed(catalog, file)) return undefined;
      if (!crossOrg && await may(context, file.id, action)) return undefined;
      if (crossOrg && await hasNoExternalSharingLabel(repository, context.workspace, file.id)) return undefined;

      const driveId = driveIdOf(catalog, file.id);
      if (!driveId) {
        // Personal file or folder: routes strictly to its owner (N=1); if owner left, escalates to administrators (AGP-033).
        const here = !memberships?.roles || (await memberships.roles(context.workspace, [file.owner])).has(file.owner);
        const payload: DriveAccessPayload = {
          role,
          isDriveRoot: false,
          ...(crossOrg ? { crossOrganization: true, sourceWorkspace: crossOrg.sourceWorkspace } : {}),
        };
        return {
          name: file.name,
          payload,
          requiredApprovals: 1,
          route: here && file.owner !== context.actor.id ? [[{ kind: "person", id: file.owner }]] : [],
        };
      }

      const isDriveRoot = driveId === file.id;
      const drive = (await repository.teamDrives(context.workspace, context.actor.id)).find((entry) => entry.id === driveId);
      if (!drive || drive.removed || drive.trashedAt !== undefined) return undefined;
      const governance = normalizeTeamDriveGovernance(drive.governance);
      const policy = governance.accessApproval;

      if (crossOrg) {
        if (!drive.settings.allowGuests || !policy.allowCrossOrganizationRequests) return undefined;
      } else {
        const isHumanGuest = context.role === "guest" && context.actor.kind !== "service";
        if (isHumanGuest && !drive.settings.allowGuests) return undefined;
        if (!isHumanGuest && context.actor.kind === "person" && !policy.allowCrossDepartmentRequests) {
          if (await isCrossDepartmentMember(memberships, context.workspace, context.actor.id, governance.ownerDepartmentId)) {
            return undefined;
          }
        }
      }

      if (!isDriveRoot && !drive.settings.allowNonMembers) {
        const effectiveRole = crossOrg ? undefined : await resolveEffectiveDriveRole(drive, context, memberships);
        if (!effectiveRole) return undefined;
      }

      const requiredApprovals = Math.min(20, Math.max(1, Math.trunc(policy.requiredApprovals)));
      const useLegacyManagers = !isDriveRoot && policy.approverSource === "drive_managers" && requiredApprovals === 1;
      const decider = useLegacyManagers
        ? { kind: "managers" as const, type: DRIVE_MANAGERS, id: driveId }
        : { kind: "managers" as const, type: DRIVE_GOVERNANCE, id: `${driveId}:access` };

      // When N > 1, administrator fallback is disabled; ensure at least one eligible approver exists so routing never throws internal.
      if (requiredApprovals > 1) {
        const pool = await resolveDriveApproverPool(repository, memberships, context.workspace, driveId, "access", drive);
        if (!pool.length) return undefined;
      }

      const payload: DriveAccessPayload = {
        role,
        isDriveRoot,
        ...(crossOrg ? { crossOrganization: true, sourceWorkspace: crossOrg.sourceWorkspace } : {}),
      };
      return {
        name: file.name,
        payload,
        route: [[decider]],
        requiredApprovals,
        escalateToAdministrators: requiredApprovals === 1,
      };
    },
    async withDecision(request, context, decision, change) {
      const payload = request.payload as DriveAccessPayload | undefined;
      const isDriveRoot = Boolean(payload?.isDriveRoot);
      const crossOrganization = Boolean(payload?.crossOrganization);

      // Admit a cross-organization guest cleanly on the organization store BEFORE entering the access/drive
      // transaction so SQLite and PostgreSQL never nest an organization write inside another store's lock.
      if (decision === "approve" && crossOrganization) {
        const needed = Math.max(1, request.requiredApprovals ?? 1);
        const priorVotes = request.approvals ?? [];
        const alreadyVoted = priorVotes.some((vote) => vote.id === context.actor.id);
        if (!alreadyVoted && priorVotes.length + 1 >= needed) {
          const checked = await assertDeciderAllowed(repository, request, context, decision);
          if (checked) {
            const driveId = driveIdOf(checked.catalog, checked.file.id);
            await checkCrossOrgPolicy(
              repository,
              request.workspace,
              checked.file.id,
              driveId,
              request.asker.id,
              request.asker.kind,
              payload?.sourceWorkspace,
            );
            if (!memberships?.admitGuest) {
              throw new WorkspaceError("not_configured", "Cross-organization guest admission is not available.");
            }
            await memberships.admitGuest(request.workspace, request.asker.id);
            await options.trustedDomains?.checkUser(request.workspace, request.asker.id, "share");
          }
        }
      }

      // Whole Shared Drive root approvals mutate `team_drive_members` (drive store), not `access` grants.
      // Open a transaction read scope inside `drive.atomically` so `memberships` / `trustedDomains` readJoins participate cleanly.
      if (isDriveRoot) {
        const readScope = memberships?.withTransactionReads ?? authorization.withTransactionReads;
        return repository.atomically((store) => {
          const run = () => driveChanges.run(store, async () => {
            await assertDeciderAllowed(store, request, context, decision);
            return change();
          });
          return readScope ? readScope(run) : run();
        });
      }

      if (!authorization.withGrantChanges) throw new WorkspaceError("not_configured", "Deciding file access requires transactional sharing.");
      return authorization.withGrantChanges(async () => {
        await assertDeciderAllowed(repository, request, context, decision);
        return change();
      });
    },
    async approve(request, decider) {
      const store = currentStore();
      const { role, isDriveRoot, crossOrganization, sourceWorkspace } = request.payload as DriveAccessPayload;
      const resource = fileRef(request.workspace, request.resource!.id);
      const { id, name, kind } = request.asker;
      if (kind !== "person" && kind !== "service" && kind !== "agent" && kind !== "system") {
        throw new WorkspaceError("precondition_failed", "The requester is no longer available.");
      }

      const catalog = await store.catalog(request.workspace);
      const file = catalog.find((entry) => entry.id === request.resource!.id);
      if (!file || file.source || isTrashed(catalog, file)) {
        throw new WorkspaceError("precondition_failed", "The file is no longer available to share.");
      }
      const driveId = driveIdOf(catalog, file.id);

      if (crossOrganization) {
        await checkCrossOrgPolicy(store, request.workspace, file.id, driveId, id, kind, sourceWorkspace);
        const existing = memberships?.membership ? await memberships.membership(request.workspace, id) : undefined;
        if (!existing) {
          if (!memberships?.admitGuest) {
            throw new WorkspaceError("not_configured", "Cross-organization guest admission is not available.");
          }
          await memberships.admitGuest(request.workspace, id);
        }
        await options.trustedDomains?.checkUser(request.workspace, id, "share");
      }

      const member = kind === "person" && memberships?.roles ? (await memberships.roles(request.workspace, [id])).get(id) : undefined;
      if (kind === "person" && memberships?.roles && !member) {
        throw new WorkspaceError("precondition_failed", "The requester is no longer an active member.");
      }

      // Shared Drive root approval: atomically add requester to team_drive_members so access cascades down to every document inside.
      if (isDriveRoot || (driveId && driveId === file.id)) {
        const targetDriveId = driveId ?? file.id;
        const drive = (await store.teamDrives(request.workspace, id)).find((entry) => entry.id === targetDriveId);
        if (!drive || drive.trashedAt !== undefined) {
          throw new WorkspaceError("precondition_failed", "The shared drive is no longer available.");
        }
        if (member === "guest" && kind !== "service" && !drive.settings.allowGuests) {
          throw new WorkspaceError("forbidden", "The shared drive does not allow organization guests.");
        }
        const wantedDriveRole = teamDriveRoleFor[role];
        if (!drive.removed && drive.role && higherTeamDriveRole(drive.role, wantedDriveRole) === drive.role) {
          return;
        }
        await store.putTeamDriveMember(request.workspace, targetDriveId, id, wantedDriveRole);
        await announce?.(
          callerOf(decider),
          teamDriveEvents.memberAdded.type,
          { id: targetDriveId, userId: id, role: wantedDriveRole, ...(kind === "service" ? { kind: "service" } : {}) },
          targetDriveId,
        );
        return;
      }

      // Single file or sub-folder approval: grant ONLY on that resource (NEVER add to team_drive_members!).
      const asker: ExecutionContext = {
        workspace: request.workspace, requestId: decider.requestId, channel: "automation", scopes: ["read"],
        actor: { id, name, kind }, role: kind === "service" ? "guest" : member,
      };
      try {
        const current = await authorization.explain(asker, resource);
        if (current.actions[actionOf[role]].allowed) return;
        if (atLeast(current.role ?? undefined, role)) throw new WorkspaceError("precondition_failed", "The file's current sharing rules prevent the requested access.");
      } catch (error) {
        if (!isWorkspaceError(error) || error.code !== "not_found") throw error;
      }
      const subject = { kind: "user" as const, id };
      try {
        await authorization.grant(decider, resource, subject, role);
      } catch (error) {
        if (!isWorkspaceError(error) || (error.code !== "forbidden" && error.code !== "not_found")) throw error;
        const stage = request.route[request.stage] ?? [];
        // An administrator the request reached shares what they have no role on, as Admin does (W13).
        if (administers(decider.role) && stage.includes(deciderKey({ kind: "administrators" }))) {
          await authorization.administerGrant(decider, resource, subject, role);
          return;
        }
        // A Shared Drive governance approver (department_heads, designated, org_admins) who is not a drive manager
        // still commits the approved single-file grant through the authorization service's grantable rules
        // (enforcing allowNonMembers, allowGuests, noExternalSharing, and trustedDomains).
        const isGovernanceStage = Boolean(driveId && stage.includes(deciderKey({ kind: "managers", type: DRIVE_GOVERNANCE, id: `${driveId}:access` })));
        if (isGovernanceStage && !(await managedDrives(decider)).includes(driveId!)) {
          const delegated: ExecutionContext = administers(decider.role) ? decider : { ...decider, role: "admin" };
          await authorization.administerGrant(delegated, resource, subject, role);
          return;
        }
        throw error;
      }
    },
  });

  const definition: CapabilityDefinition = {
    id: "drive.access.request", version: 1, module: "drive", kind: "command", effect: "write", execution: "inline", idempotent: true, openWorld: false,
    channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: REQUEST_RESOURCE, reaches: ["people"] }],
    description: "Asks whoever may grant it for access to a file, folder, or shared drive the caller cannot open or can only read: a personal file's owner, a shared drive's configured governance approvers (supporting multi-approver quorum), or cross-organization approvers when targetWorkspace is given. Answers the request, which workspace.request.get follows; asking again while it waits answers the same one.",
    input: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, maxLength: 200, description: "The id of the file, folder, or shared drive, as its link has it." },
        role: { enum: [...askableRoles], description: "The access asked for: viewer unless given." },
        message: { type: "string", maxLength: 500, description: "A few words for whoever decides." },
        targetWorkspace: { type: "string", minLength: 1, maxLength: 200, description: "Optional target organization id for cross-organization access requests." },
      },
    },
    output: requestSchema,
  };
  return [{
    definition,
    async run(input: { id: string; role?: Askable; message?: string; targetWorkspace?: string }, context: ExecutionContext) {
      const role = input.role ?? "viewer";
      const message = input.message?.trim() ? input.message.trim() : undefined;
      const targetWorkspace = input.targetWorkspace?.trim() || undefined;

      if (targetWorkspace && targetWorkspace !== context.workspace) {
        if (context.actor.kind !== "person") {
          throw new WorkspaceError("not_found", "There is no such file to ask for access to.");
        }
        const catalog = await repository.catalog(targetWorkspace);
        const file = catalog.find((entry) => entry.id === input.id);
        if (!file || file.source || isTrashed(catalog, file)) {
          throw new WorkspaceError("not_found", "There is no such file to ask for access to.");
        }
        const existing = memberships?.membership
          ? await memberships.membership(targetWorkspace, context.actor.id)
          : (() => undefined)();
        if (existing?.state === "suspended") {
          throw new WorkspaceError("forbidden", "Your membership in the target organization is suspended.");
        }
        const activeRole = existing?.state === "active"
          ? existing.role
          : memberships
            ? (await memberships.of(context.actor.id)).find((org) => org.id === targetWorkspace)?.role
            : undefined;
        if (activeRole && await may({ ...context, workspace: targetWorkspace, role: activeRole }, input.id, actionOf[role])) {
          throw new WorkspaceError("conflict", "You have that access to it already.", { retryable: false });
        }
        if (await hasNoExternalSharingLabel(repository, targetWorkspace, file.id)) {
          throw new WorkspaceError("forbidden", "This file's sensitivity label does not allow cross-organization access requests.");
        }
        await checkCrossOrgTrustedDomains(targetWorkspace, context.workspace, context.actor.id);
        const driveId = driveIdOf(catalog, file.id);
        if (driveId) {
          const drive = (await repository.teamDrives(targetWorkspace, context.actor.id)).find((entry) => entry.id === driveId);
          if (!drive || drive.removed || drive.trashedAt !== undefined) {
            throw new WorkspaceError("not_found", "There is no such file to ask for access to.");
          }
          const governance = normalizeTeamDriveGovernance(drive.governance);
          if (!drive.settings.allowGuests || !governance.accessApproval.allowCrossOrganizationRequests) {
            throw new WorkspaceError("not_found", "There is no such file to ask for access to.");
          }
          if (driveId !== file.id && !drive.settings.allowNonMembers && !drive.role) {
            throw new WorkspaceError("not_found", "There is no such file to ask for access to.");
          }
        }
        const requestContext: ExecutionContext = { ...context, workspace: targetWorkspace, role: activeRole };
        crossOrgMeta.set(requestContext, { sourceWorkspace: context.workspace });
        const request = await requests.askAccess(
          requestContext,
          { type: FILE, id: input.id },
          actionOf[role],
          { ...(message ? { message } : {}) },
        );
        if (!request) throw new WorkspaceError("not_found", "There is no such file to ask for access to.");
        return requests.get(requestContext, request.id);
      }

      if (await may(context, input.id, actionOf[role])) throw new WorkspaceError("conflict", "You have that access to it already.", { retryable: false });
      const request = await requests.askAccess(context, { type: FILE, id: input.id }, actionOf[role], { ...(message ? { message } : {}) });
      // Nothing to ask for says no more than a file that is not there does.
      if (!request) throw new WorkspaceError("not_found", "There is no such file to ask for access to.");
      return requests.get(context, request.id);
    },
  } as Capability];
}
