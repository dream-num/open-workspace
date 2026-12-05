import { administrationLeftOut, type CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { planUpdate, type FilePatch, type WorkspaceFile } from "@open-workspace/core/files";
import { administers, type WorkspaceRole } from "@open-workspace/core/organization";
import {
  teamDriveEvents, teamDriveOperations, teamDriveRoles, teamDriveSchema, teamDriveSettingKeys, type TeamDrive,
  type TeamDriveMember, type TeamDriveMemberChange, type TeamDrivePatch, type TeamDriveRole, type TeamDriveSetting,
} from "@open-workspace/core/team-drives";
import { SHARED_DRIVE_DEFAULT_MAX_MEMBERS } from "@open-workspace/core/drive-ai";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Caller } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import type { TrustedDomains } from "@open-workspace/server-core/trusted-domains";
import type { Announce } from "./documents.ts";
import type { FilesRepository, StoredTeamDrive } from "./repository.ts";

interface TeamDriveOptions {
  repository: FilesRepository;
  announce: Announce;
  memberships?: Memberships;
  /** Which ids are service accounts of the organization (decision 0056), which a shared drive takes as members too. */
  serviceAccounts?: ServiceAccounts;
  trustedDomains?: TrustedDomains;
  /** Maximum active members permitted per shared drive (BP32; defaults to 600). */
  maxMembers?: (workspace: string) => Promise<number>;
  create(caller: Caller, name: string): Promise<WorkspaceFile>;
}

interface MemberReference { id: string; userId: string }
interface AdminSetting {
  id: string;
  key: TeamDriveSetting;
  value: boolean;
  expectedVersion: number;
  /** Leave the lock as it is, remove it, or replace its reason. */
  lock?: string | null;
}

const base = { version: 1, module: "drive", execution: "inline", channels: ["http", "mcp", "cli", "automation"], openWorld: false } as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const command = { ...base, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] } } as const;
const admin = { channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, audited: true } as const;
const adminDriveSchema = {
  ...teamDriveSchema,
  properties: {
    ...teamDriveSchema.properties,
    trashedAt: { type: "number" },
    members: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["userId", "role"],
        properties: {
          userId: { type: "string", minLength: 1 }, role: { enum: [...teamDriveRoles] },
          name: { type: "string" }, kind: { const: "service" }, inactive: { const: true },
        },
      },
    },
  },
};
const settingInput = {
  type: "object", additionalProperties: false, required: ["id", "key", "value", "expectedVersion"],
  properties: {
    id: { type: "string", minLength: 1 }, key: { enum: [...teamDriveSettingKeys] }, value: { type: "boolean" },
    expectedVersion: { type: "integer", minimum: 0 }, lock: { type: ["string", "null"], pattern: "\\S" },
  },
} as const;
const notFound = () => new WorkspaceError("not_found", "The requested item is unavailable.");
const managerOnly = () => new WorkspaceError("forbidden", "Only a manager can do that.");
const changedSettings = () => new WorkspaceError("conflict", "The settings have changed. Reload them and try again.");
const requireAdmin = (context: ExecutionContext) => {
  if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's owners and administrators can manage its shared drives from Admin.");
};

/**
 * Whether the caller stands as a guest for a shared drive's guest setting. The organization's own service accounts
 * have a guest's standing everywhere else, but a drive takes them as the organization's own (K6, the owner's choice):
 * a token of a service account only ever acts in its own organization, so one of another stays an outsider.
 */
const isGuest = (context: ExecutionContext) => context.role === "guest" && context.actor.kind !== "service";

function roleOf(drive: StoredTeamDrive, context: ExecutionContext): TeamDriveRole | undefined {
  if (drive.removed || !context.role || context.actor.kind === "system") return undefined;
  if (isGuest(context) && !drive.settings.allowGuests) return undefined;
  return drive.role;
}

/** Root membership and policy changes use the catalog transaction and never pass through a file-content operation. */
export function teamDriveCapabilities({ repository, announce, memberships, serviceAccounts, trustedDomains, maxMembers, create }: TeamDriveOptions): Capability[] {
  const capability = <Input,>(definition: CapabilityDefinition, run: Capability<Input>["run"]): Capability => ({
    definition, run,
    availability: () => definition.kind === "command" && repository.readOnly
      ? { state: "unsupported", reason: "The store this workspace keeps its files in only reads." }
      : { state: "ready" },
  } as Capability);

  const onDrive = <Input,>(definition: CapabilityDefinition, run: Capability<Input>["run"]) =>
    capability<Input>({ ...definition, acts: definition.acts.map(act => ({ ...act, target: "id" })) }, run);

  async function findDrive(store: FilesRepository, context: ExecutionContext, id: string, options: { fromAdmin?: boolean; includeTrash?: boolean } = {}) {
    const { fromAdmin, includeTrash } = options;
    if (fromAdmin) requireAdmin(context);
    const drive = (await store.teamDrives(context.workspace, context.actor.id)).find((row) => row.id === id);
    if (!drive || (!fromAdmin && (!roleOf(drive, context) || (!includeTrash && drive.trashedAt !== undefined)))) throw notFound();
    return drive;
  }

  function summary(context: ExecutionContext, drive: StoredTeamDrive, fromAdmin = false): TeamDrive & { trashedAt?: number } {
    const { id, name, settings, settingsVersion, locks, trashedAt } = drive;
    const role = roleOf(drive, context);
    return { id, name, settings, settingsVersion, locks, ...(role ? { role } : {}), ...(fromAdmin && trashedAt !== undefined ? { trashedAt } : {}) };
  }

  async function workspaceRole(workspace: string, userId: string) {
    return (await memberships?.of(userId))?.find((organization) => organization.id === workspace)?.role;
  }

  /**
   * Who an id is in the organization: a member with their role, or one of its service accounts (decision 0056).
   * A service account keeps the guest's standing its token gives it everywhere else, but a shared drive counts the
   * organization's own as internal members, as agent-first asks (the owner's choice for K6): a drive that keeps
   * guests out still takes them, and turning guests off leaves them their reach. One of another organization is no
   * one here, and a disabled one is answered as no one: it keeps its place and reaches nothing.
   */
  async function standingOf(workspace: string, userId: string): Promise<{ role: WorkspaceRole; service?: true } | undefined> {
    const role = await workspaceRole(workspace, userId);
    if (role) return { role };
    const account = await serviceAccounts?.of(userId);
    return account?.workspace === workspace && account.active ? { role: "guest", service: true } : undefined;
  }

  /** Administrators can revoke dormant memberships without restoring the person's access first. */
  async function withMembers(context: ExecutionContext, drives: StoredTeamDrive[], fromAdmin = false) {
    const members = await Promise.all(drives.map(({ id }) => repository.teamDriveMembers(context.workspace, id)));
    const users = [...new Set(members.flatMap((list) => list.map(({ userId }) => userId)))];
    const roles = memberships?.roles
      ? await memberships.roles(context.workspace, users)
      : new Map(await Promise.all(users.map(async (userId) => [userId, await workspaceRole(context.workspace, userId)] as const)));
    // Those the directory does not know may be the organization's service accounts, named and marked as such.
    const unknown = users.filter((userId) => roles.get(userId) === undefined);
    const accounts = new Map(serviceAccounts && unknown.length
      ? (await Promise.all(unknown.map((userId) => serviceAccounts.of(userId))))
        .filter((account) => account?.workspace === context.workspace).map((account) => [account!.id, account!] as const)
      : []);
    const active = (member: TeamDriveMember, drive: StoredTeamDrive) => {
      const account = accounts.get(member.userId);
      if (account) return account.active;
      if (!memberships) return true;
      const role = roles.get(member.userId);
      return role !== undefined && (role !== "guest" || drive.settings.allowGuests);
    };
    return drives.map((drive, index) => ({
      ...summary(context, drive, fromAdmin),
      members: members[index].flatMap((listed) => {
        const account = accounts.get(listed.userId);
        const member: TeamDriveMember = account ? { ...listed, name: account.name, kind: "service" } : listed;
        if (active(member, drive)) return [member];
        return fromAdmin ? [{ ...member, inactive: true as const }] : [];
      }),
    }));
  }

  async function list(context: ExecutionContext, fromAdmin = false, includeMemberCounts = false) {
    if (fromAdmin) requireAdmin(context);
    const drives = await repository.teamDrives(context.workspace, context.actor.id);
    if (fromAdmin) return withMembers(context, drives, true);
    const visible = drives.filter(drive => drive.trashedAt === undefined && roleOf(drive, context));
    if (!includeMemberCounts) return visible.map(drive => summary(context, drive));
    return (await withMembers(context, visible)).map(({ members, ...drive }) => ({ ...drive, memberCount: members.length }));
  }

  async function detail(context: ExecutionContext, id: string, fromAdmin = false) {
    const drive = await findDrive(repository, context, id, { fromAdmin });
    const [result] = await withMembers(context, [drive], fromAdmin);
    return result;
  }

  async function changeEntry(store: FilesRepository, context: ExecutionContext, id: string, patch: FilePatch) {
    const entry = planUpdate(await store.catalog(context.workspace), id, patch, Date.now());
    const caller = callerOf(context);
    await store.put(context.workspace, caller.user, entry);
    await announce(caller, "files.file.changed", { id, kind: entry.kind, fields: Object.keys(patch) }, id);
    return entry;
  }

  async function notifyChange(context: ExecutionContext, id: string, fields: Array<"name" | "settings" | "members" | "trashedAt">) {
    if (fields.length) await announce(callerOf(context), teamDriveEvents.changed.type, { id, fields }, id);
  }

  async function storeSettings(store: FilesRepository, context: ExecutionContext, drive: StoredTeamDrive, expectedVersion: number | undefined) {
    if (expectedVersion !== drive.settingsVersion || !await store.putTeamDriveSettings(context.workspace, drive)) throw changedSettings();
    return { ...drive, settingsVersion: drive.settingsVersion + 1 };
  }

  async function update(input: TeamDrivePatch, context: ExecutionContext) {
    const { id, name, settings, expectedVersion } = input;
    if (name === undefined && settings === undefined) throw new WorkspaceError("invalid_input", "Supply a name or settings.");
    if (settings !== undefined && expectedVersion === undefined) throw new WorkspaceError("invalid_input", "Settings changes require expectedVersion.");
    const drive = await repository.atomically(async (store) => {
      let current = await findDrive(store, context, id);
      if (roleOf(current, context) !== "manager") throw managerOnly();
      const changed: Array<"name" | "settings"> = [];
      if (settings) {
        for (const key of teamDriveSettingKeys) {
          if (settings[key] !== undefined && settings[key] !== current.settings[key] && current.locks[key]) {
            throw new WorkspaceError("forbidden", `An administrator locked this setting: ${current.locks[key].reason}`);
          }
        }
        current = await storeSettings(store, context, { ...current, settings: { ...current.settings, ...settings } }, expectedVersion);
        changed.push("settings");
      }
      if (name !== undefined && name.trim() !== current.name) {
        const entry = await changeEntry(store, context, id, { name: name.trim() });
        current = { ...current, name: entry.name };
        changed.push("name");
      }
      await notifyChange(context, id, changed);
      return current;
    });
    if (!roleOf(drive, context)) return summary(context, drive);
    const [result] = await withMembers(context, [drive]);
    return result;
  }

  async function archive(context: ExecutionContext, id: string) {
    await repository.atomically(async (store) => {
      const drive = await findDrive(store, context, id, { includeTrash: true });
      if (roleOf(drive, context) !== "manager") throw managerOnly();
      if (drive.trashedAt !== undefined) return;
      await changeEntry(store, context, id, { trashedAt: Date.now() });
      await notifyChange(context, id, ["trashedAt"]);
    });
    return { id };
  }

  async function setMember(input: TeamDriveMemberChange, context: ExecutionContext, action: "add" | "update", fromAdmin = false) {
    const { id, userId, role } = input;
    // Check membership outside the catalog transaction. A suspension also blocks the account when it tries to use a grant.
    if (fromAdmin) requireAdmin(context);
    if (fromAdmin && userId === context.actor.id) throw new WorkspaceError("forbidden", "An administrator cannot grant themselves access from Admin.");
    const standing = await standingOf(context.workspace, userId);
    if (standing?.role === "guest" && !standing.service) await trustedDomains?.checkUser(context.workspace, userId, "share");
    const memberLimit = action === "add"
      ? (maxMembers ? await maxMembers(context.workspace) : SHARED_DRIVE_DEFAULT_MAX_MEMBERS)
      : undefined;
    const drive = await repository.atomically(async (store) => {
      const current = await findDrive(store, context, id, { fromAdmin });
      if (!fromAdmin && roleOf(current, context) !== "manager") throw managerOnly();
      if (!standing) throw new WorkspaceError("invalid_input", "Choose an active member or an active service account of this organization.");
      if (standing.role === "guest" && !standing.service && !current.settings.allowGuests) throw new WorkspaceError("forbidden", "The settings do not allow organization guests.");
      const existingMembers = await store.teamDriveMembers(context.workspace, id);
      const previous = existingMembers.find((entry) => entry.userId === userId);
      if (previous?.role === role) return current;
      if (previous && action === "add") throw new WorkspaceError("conflict", "That person is already a member. Change their role instead.");
      if (!previous && action === "update") throw new WorkspaceError("not_found", "That person is not on the member list.");
      if (!previous && action === "add" && memberLimit !== undefined && existingMembers.length >= memberLimit) {
        throw new WorkspaceError(
          "invalid_input",
          `This shared drive has reached its limit of ${memberLimit.toLocaleString("en-US")} members.`,
          { detail: { reason: "SHARED_DRIVE_MEMBER_LIMIT", driveId: id, limit: memberLimit, current: existingMembers.length } },
        );
      }
      await store.putTeamDriveMember(context.workspace, id, userId, role);
      if (previous) {
        await notifyChange(context, id, ["members"]);
      } else {
        await announce(callerOf(context), teamDriveEvents.memberAdded.type, { id, userId, role, ...(standing.service ? { kind: "service" } : {}) }, id);
      }
      return userId === context.actor.id ? { ...current, role } : current;
    });
    const [result] = await withMembers(context, [drive], fromAdmin);
    return result;
  }

  async function removeMember({ id, userId }: MemberReference, context: ExecutionContext, fromAdmin = false) {
    await repository.atomically(async (store) => {
      const drive = await findDrive(store, context, id, { fromAdmin });
      if (!fromAdmin && userId !== context.actor.id && roleOf(drive, context) !== "manager") throw managerOnly();
      const members = await store.teamDriveMembers(context.workspace, id);
      if (!members.some((member) => member.userId === userId)) return;
      await store.putTeamDriveMember(context.workspace, id, userId, null);
      await announce(callerOf(context), teamDriveEvents.memberRemoved.type, { id, userId }, id);
    });
    return { id };
  }

  /** Lists active service accounts of the organization for a member who manages this shared drive (K6). */
  async function pickableServiceAccounts(id: string, context: ExecutionContext) {
    const drive = await findDrive(repository, context, id);
    if (roleOf(drive, context) !== "manager") throw managerOnly();
    // Service accounts and organization guests never enumerate the organization's directory or service accounts (decision 0056).
    if (context.actor.kind === "service" || context.role === "guest") {
      throw new WorkspaceError("forbidden", "Only organization members who manage this shared drive can list the organization's service accounts.");
    }
    const listed = await serviceAccounts?.active?.(context.workspace) ?? [];
    return { accounts: listed.map(({ id: accountId, name }) => ({ id: accountId, name })) };
  }

  async function adminSetting({ id, key, value, expectedVersion, lock }: AdminSetting, context: ExecutionContext) {
    const drive = await repository.atomically(async (store) => {
      const current = await findDrive(store, context, id, { fromAdmin: true });
      const locks = { ...current.locks };
      if (lock === null) delete locks[key];
      if (typeof lock === "string") locks[key] = { reason: lock.trim(), by: context.actor.id, at: Date.now() };
      const result = await storeSettings(store, context, { ...current, locks, settings: { ...current.settings, [key]: value } }, expectedVersion);
      await notifyChange(context, id, ["settings"]);
      return result;
    });
    const [result] = await withMembers(context, [drive], true);
    return result;
  }

  return [
    capability<{ name: string }>({
      ...command, ...teamDriveOperations.create, idempotent: false,
      description: "Creates a shared drive owned by the organization and makes the caller its first manager.",
    }, async ({ name }, context) => {
      if (!context.role || context.role === "guest" || context.actor.kind === "system") {
        throw new WorkspaceError("forbidden", "Only members of an organization can create a shared drive.");
      }
      const entry = await create(callerOf(context), name.trim());
      return detail(context, entry.id);
    }),
    capability({ ...query, ...teamDriveOperations.list, description: "Lists the shared drives the caller is a member of, each with its name, its settings and their locks, and the caller's role in it." }, (input: { includeMemberCounts?: boolean }, context) => list(context, false, input.includeMemberCounts)),
    onDrive<{ id: string }>({
      ...query, ...teamDriveOperations.get, description: "Reads a shared drive's settings and members. The caller must be a member of that shared drive.",
    }, ({ id }, context) => detail(context, id)),
    onDrive<TeamDrivePatch>({
      ...command, ...teamDriveOperations.update,
      description: "Changes the name or unlocked settings of a shared drive the caller manages. Supply a name or settings. Settings changes require expectedVersion.",
    }, update),
    onDrive<{ id: string }>({
      ...command, ...teamDriveOperations.delete, effect: "destructive",
      description: "Moves a shared drive the caller manages into Trash, keeping its files and membership for restoration.",
    }, ({ id }, context) => archive(context, id)),
    onDrive<TeamDriveMemberChange>({
      ...command, ...teamDriveOperations.addMember,
      description: "Adds a person, or a service account of the organization, to a shared drive the caller manages, with the role they get in it, and answers the shared drive with its members. A service account is added by its id, as one of the organization's own, whether or not the drive allows organization guests.",
    }, (input, context) => setMember(input, context, "add")),
    onDrive<TeamDriveMemberChange>({
      ...command, ...teamDriveOperations.updateMember, description: "Changes a member's role in a shared drive the caller manages, and answers the shared drive with its members and their roles.",
    }, (input, context) => setMember(input, context, "update")),
    onDrive<MemberReference>({
      ...command, ...teamDriveOperations.removeMember, description: "Leaves a shared drive, or removes a member from a shared drive the caller manages; the files stay with the shared drive either way.",
    }, (input, context) => removeMember(input, context)),
    onDrive<{ id: string }>({
      ...query, ...teamDriveOperations.serviceAccounts,
      description: "Lists the active service accounts of the organization that an organization member managing this shared drive can add as members, returning each account's id and name only.",
    }, ({ id }, context) => pickableServiceAccounts(id, context)),

    capability({
      ...query, ...admin, ...teamDriveOperations.list, id: "drive.admin.drive.list", output: { type: "array", items: adminDriveSchema },
      description: "Lists the organization's shared drives and their active and dormant memberships for Admin. This does not open any files.",
    }, (_input, context) => list(context, true)),
    onDrive<{ id: string }>({
      ...query, ...admin, ...teamDriveOperations.get, id: "drive.admin.drive.get", output: adminDriveSchema,
      description: "Shows a shared drive's members, settings, and locks to its organization administrator without opening any files.",
    }, ({ id }, context) => detail(context, id, true)),
    onDrive<TeamDriveMemberChange>({
      ...command, ...admin, ...teamDriveOperations.addMember, id: "drive.admin.drive.member.add", output: adminDriveSchema,
      description: "Adds a member or a service account of the organization from Admin, including appointing a manager to a shared drive that has none.",
    }, (input, context) => setMember(input, context, "add", true)),
    onDrive<TeamDriveMemberChange>({
      ...command, ...admin, ...teamDriveOperations.updateMember, id: "drive.admin.drive.member.update", output: adminDriveSchema,
      description: "Changes the role of a shared drive's member from Admin, without opening any of its files, and answers the shared drive with its members.",
    }, (input, context) => setMember(input, context, "update", true)),
    onDrive<MemberReference>({
      ...command, ...admin, ...teamDriveOperations.removeMember, id: "drive.admin.drive.member.remove",
      description: "Revokes a shared drive membership from Admin, without opening any of its files; the files stay with the shared drive, not with the person.",
    }, (input, context) => removeMember(input, context, true)),
    onDrive<AdminSetting>({
      ...command, ...admin, id: "drive.admin.drive.setting.change", input: settingInput, output: adminDriveSchema,
      acts: [{ act: "manage_access", resource: "drive.drive", reaches: ["people"] }],
      description: "Sets a shared drive policy from Admin and optionally locks it with a reason or removes its lock.",
    }, adminSetting),
  ];
}
