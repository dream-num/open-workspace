import { accessSettingKeys, accessSettings, actions, atLeast, capabilityOf, fixedRole, higher, ORGANIZATION_ROLE_SUBJECT, roles, settingOf, type AccessSetting, type Action, type FileCapabilities, type Role, type Subject } from "@open-workspace/core/access";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { fileRef, FILE_RESOURCE_TYPE as FILE, isTrashed, trashedIds, type FileView, type WorkspaceFile } from "@open-workspace/core/files";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { ContentUse } from "@open-workspace/core/protection";
import { normalizeTeamDriveGovernance, type TeamDriveRole } from "@open-workspace/core/team-drives";
import type { AddressBookDirectoryPort, AddressBookPort } from "@open-workspace/server-core/address-book";
import type { PartsRefusal } from "@open-workspace/core/parts";
import type { AccessBoundary, AudienceGain, Authorization, Placement, Reach } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Caller } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import type { FileMark, FilesRepository, FirstDayPair, OwnedFile, StoredTeamDrive } from "./repository.ts";

/*
 * Who may do what to the files (W5; docs/design/permissions.md). The catalog is the organization's; what a person
 * sees of it, and may do, the authorization service decides from the grants on each file and the folders above it.
 * Without that service, as in a server started without it, each person has their own files alone, as before.
 */

export { FILE, fileRef };

export type { FileView };

const driveFileRole: Record<TeamDriveRole, Role> = {
  viewer: "viewer", commenter: "commenter", contributor: "editor", contentManager: "editor", manager: "manager",
};

const teamDriveRoleRank: Record<TeamDriveRole, number> = {
  viewer: 1,
  commenter: 2,
  contributor: 3,
  contentManager: 4,
  manager: 5,
};

/** Returns the higher of two Shared Drive roles (viewer < commenter < contributor < contentManager < manager). */
export function higherTeamDriveRole(
  left: TeamDriveRole | undefined,
  right: TeamDriveRole | undefined,
): TeamDriveRole | undefined {
  if (!left) return right;
  if (!right) return left;
  return teamDriveRoleRank[left] >= teamDriveRoleRank[right] ? left : right;
}

/**
 * Computes a caller's effective role on a Shared Drive by combining their explicit `team_drive_members` role with any
 * automatic governance audience (`"members"` for active non-guest org members; `"departments"` for active non-guest
 * members whose department chain includes a configured department or ancestor).
 *
 * Security invariants:
 * - Explicitly removed members (`drive.removed`) never regain access through default audiences.
 * - Organization guests (`role === "guest"`, non-service) NEVER receive `defaultAudience` (explicit membership only when `allowGuests`).
 * - Service accounts (`actor.kind === "service"`) receive explicit membership only, never `defaultAudience`.
 * - Callers without an org role or system actors receive `undefined`.
 */
export async function resolveEffectiveDriveRole(
  drive: StoredTeamDrive,
  context: ExecutionContext | undefined,
  memberships?: Memberships,
  cachedDepartmentChain?: () => Promise<string[]>,
): Promise<TeamDriveRole | undefined> {
  if (drive.removed) return undefined;
  if (!context) return drive.role;
  if (!context.role || context.actor.kind === "system") return undefined;
  if (context.actor.kind === "service") return drive.role;
  if (context.role === "guest") return drive.settings.allowGuests ? drive.role : undefined;

  let effective: TeamDriveRole | undefined = drive.role;
  const governance = normalizeTeamDriveGovernance(drive.governance);
  if (governance.defaultAudience === "members") {
    effective = higherTeamDriveRole(effective, governance.defaultAudienceRole);
  } else if (
    governance.defaultAudience === "departments"
    && governance.defaultDepartmentIds.length > 0
    && memberships?.departmentChain
  ) {
    const chain = cachedDepartmentChain
      ? await cachedDepartmentChain()
      : await memberships.departmentChain(context.workspace, { user: context.actor.id }).catch(() => []);
    if (chain.some((departmentId) => governance.defaultDepartmentIds.includes(departmentId))) {
      effective = higherTeamDriveRole(effective, governance.defaultAudienceRole);
    }
  }
  return effective;
}

function parentsOf<File extends WorkspaceFile>(byId: ReadonlyMap<string, File>, file: File) {
  const parents: File[] = [];
  const seen = new Set([file.id]);
  for (let id = file.parentId; id && !seen.has(id);) {
    const parent = byId.get(id);
    if (!parent) break;
    parents.push(parent);
    seen.add(id);
    id = parent.parentId;
  }
  return parents;
}

/** The project root is the Drive's catalog entry, and owns all entries below it. */
export function driveIdOf(catalog: WorkspaceFile[] | ReadonlyMap<string, WorkspaceFile>, id: string): string | undefined {
  const byId = Array.isArray(catalog) ? new Map(catalog.map(file => [file.id, file])) : catalog;
  const file = byId.get(id);
  if (!file) return undefined;
  return file.kind === "project" ? id : parentsOf(byId, file).find((parent) => parent.kind === "project")?.id;
}

/** The enrolled originals that are still personal files. Copies, transfers and files in a shared Drive are ordinary entries. */
export function firstDayOriginals(catalog: OwnedFile[], user: string, pair: FirstDayPair) {
  return catalog.filter(file => (file.id === pair.guide && file.kind === "doc" || file.id === pair.checklist && file.kind === "sheet")
    && file.owner === user && !isTrashed(catalog, file) && !driveIdOf(catalog, file.id));
}

/** Each file's owner and the folders above it, nearest first, from one read of the catalog. */
export function placementsOf(catalog: OwnedFile[], drives = new Map<string, StoredTeamDrive>(),
  boundaryFor?: (drive: StoredTeamDrive, file: OwnedFile, parents: OwnedFile[]) => AccessBoundary): Map<string, Placement> {
  const byId = new Map(catalog.map((file) => [file.id, file]));
  return new Map(catalog.map((file) => {
    const parents = parentsOf(byId, file);
    const root = file.kind === "project" ? file : parents.find((parent) => parent.kind === "project" && drives.has(parent.id));
    const drive = root && drives.get(root.id);
    const placement = { owner: drive?.id ?? file.owner, parents: parents.map((parent) => parent.id) };
    return [file.id, drive && boundaryFor ? { ...placement, boundary: boundaryFor(drive, file, parents) } : placement];
  }));
}

const everything = Object.fromEntries(Object.keys(capabilityOf).map((name) => [name, true])) as unknown as FileCapabilities;

/** On a mounted file every action is answered here, and only reading is allowed: no role, grant or setting adds to it. */
const mountActions = Object.fromEntries(actions.map((action) => [action, action === "read"])) as Record<Action, boolean>;
/**
 * The line around a file mounted from an outside source (sources.ts): it is the person's who mounted it and hidden
 * from everyone else, it only reads, and no grant may be put on it. The authorization service answers every check
 * from this, so each way in is refused in the one place that decides, whatever it is called.
 */
const mountBoundary = (file: OwnedFile, caller: Caller): AccessBoundary => {
  const own = file.owner === caller.user && caller.context?.actor.kind !== "system";
  return { id: file.id, ...(own ? { role: "viewer" as const } : {}), hidden: !own, actions: mountActions, permitsGrant: async () => false };
};

export function filesAccess(repository: FilesRepository, authorization: Authorization | undefined, memberships?: Memberships,
  /** Says why a mounted file refuses a change, by the name of where it is kept (sources.ts). */
  mountRefusal?: (file: OwnedFile) => WorkspaceError,
  /** Which ids are the organization's service accounts, which a shared drive counts as its own members (K6). */
  serviceAccounts?: ServiceAccounts) {
  async function placements(caller: Caller, catalog: OwnedFile[], store = repository, fullCatalog = false, departments?: string[]) {
    const placed = await placedInDrives(caller, catalog, store, departments);
    for (const file of catalog) {
      // A mount keeps no place of its own in a Drive: its line replaces whatever the folders above would give.
      if (file.source) placed.set(file.id, { owner: file.owner, parents: placed.get(file.id)?.parents ?? [], boundary: { ...mountBoundary(file, caller), ...(mountRefusal ? { refusal: () => mountRefusal(file) } : {}) } });
    }
    // Enforce BP30/BP52 sensitivity label policy rules (noExternalSharing, noDownload) on labelled files.
    if (placed.size) {
      // Listing the entire Drive need not send every file id back to the database.
      const assigned = await store.fileLabelRules(caller.workspace, fullCatalog ? undefined : [...placed.keys()]);
      const byFile = new Map<string, { noExternalSharing: boolean; noDownload: boolean; names: string[] }>();
      for (const { fileId, name, rules } of assigned) {
        if (!rules?.noExternalSharing && !rules?.noDownload) continue;
        const current = byFile.get(fileId) ?? { noExternalSharing: false, noDownload: false, names: [] };
        if (rules.noExternalSharing) current.noExternalSharing = true;
        if (rules.noDownload) current.noDownload = true;
        if (!current.names.includes(name)) current.names.push(name);
        byFile.set(fileId, current);
      }
      const callerIsGuest = caller.context?.role === "guest" && caller.context.actor.kind !== "service";
      for (const [fileId, rule] of byFile) {
        const existing = placed.get(fileId);
        if (!existing) continue;
        const labelList = rule.names.join(", ");
        placed.set(fileId, {
          ...existing,
          restrictions: {
            ...(rule.noExternalSharing && callerIsGuest ? { denyAll: true } : {}),
            ...(rule.noDownload ? { actions: { download: false, export: false, print: false } } : {}),
            ...(rule.noExternalSharing ? {
              async permitsGrant(subject) {
                // "members" and "organization.role" reach active non-guest organization members only (authorization/service.ts, org-roles.ts).
                if (subject.kind === "members" || subject.kind === ORGANIZATION_ROLE_SUBJECT) return true;
                if (subject.kind === "group") {
                  if (!memberships?.groupMemberUsers || !memberships?.roles) return false;
                  const memberIds = await memberships.groupMemberUsers(caller.workspace, subject.id);
                  if (!memberIds.length) return true;
                  const roles = await memberships.roles(caller.workspace, memberIds);
                  for (const uid of memberIds) {
                    const role = roles.get(uid);
                    if (!role || role === "guest") return false;
                  }
                  return true;
                }
                if (subject.kind !== "user") return false;
                if (memberships) {
                  const membership = memberships.membership
                    ? await memberships.membership(caller.workspace, subject.id)
                    : (await memberships.of(subject.id)).find((entry) => entry.id === caller.workspace);
                  if (membership) return membership.role !== "guest";
                }
                const account = await serviceAccounts?.of(subject.id);
                return Boolean(account?.active && account.workspace === caller.workspace);
              },
            } : {}),
            refusal(action) {
              if (rule.noExternalSharing && (action === "share" || callerIsGuest)) {
                return new WorkspaceError("forbidden", `Sensitivity label "${labelList}" prohibits sharing or accessing this file outside the organization.`);
              }
              return new WorkspaceError("forbidden", `Sensitivity label "${labelList}" prohibits downloading, exporting, or printing this file.`);
            },
          },
        });
      }
    }
    return placed;
  }
  async function placedInDrives(caller: Caller, catalog: OwnedFile[], store: FilesRepository, departments?: string[]) {
    if (!catalog.some((file) => file.kind === "project")) return placementsOf(catalog);
    const rawDrives = await store.teamDrives(caller.workspace, caller.user);
    const drives = new Map(rawDrives.map((drive) => [drive.id, drive]));
    let departmentChainPromise = departments && Promise.resolve(departments);
    const getDepartmentChain = () => {
      if (!departmentChainPromise) {
        departmentChainPromise = caller.context && memberships?.departmentChain
          ? memberships.departmentChain(caller.workspace, { user: caller.user }).catch(() => [])
          : Promise.resolve([]);
      }
      return departmentChainPromise;
    };
    const effectiveRoles = new Map<string, TeamDriveRole | undefined>();
    for (const drive of rawDrives) {
      effectiveRoles.set(drive.id, await resolveEffectiveDriveRole(drive, caller.context, memberships, getDepartmentChain));
    }
    return placementsOf(catalog, drives, (drive, file, parents) => {
      const effectiveRole = effectiveRoles.get(drive.id);
      const role = effectiveRole && driveFileRole[effectiveRole];
      const root = file.id === drive.id;
      const manages = effectiveRole === "manager";
      const organizes = manages || effectiveRole === "contentManager";
      // The organization's own service accounts are not its guests to a shared drive (K6, the owner's choice); their
      // tokens act only in their own organization, so one of another never gets here as a member.
      const guest = caller.context?.role === "guest" && caller.context.actor.kind !== "service";
      const outsideOrganization = Boolean(caller.context && (!caller.context.role || caller.context.actor.kind === "system"));
      return {
        id: drive.id, role,
        // A non-member never sees the Shared Drive root itself (strict no-upward-leakage), and sees individual files
        // inside the drive only via direct grants when `allowNonMembers` is enabled.
        hidden: drive.removed || outsideOrganization ||
          (guest && !drive.settings.allowGuests) || (!role && (root || !drive.settings.allowNonMembers)),
        actions: root ? { edit: manages, manage_access: manages, share: false, move: false, trash: manages, restore: manages, delete: manages }
          : { move: organizes, trash: organizes, restore: organizes, delete: manages },
        floors: drive.settings.allowViewerCopies ? {} : { copy: "editor", take_out: "editor" },
        creators: [file, ...parents].filter((entry) => entry.id !== drive.id)
          .map((entry) => ({ resource: entry.id, user: entry.owner, createdAt: entry.createdAt })),
        creatorsManage: drive.settings.creatorsManage,
        // The drive's members, read only to say who a move gives the file to (issue #481).
        async members() {
          const entries: { subject: Subject; role: Role }[] = (await store.teamDriveMembers(caller.workspace, drive.id))
            .filter((member) => member.role)
            .map((member) => ({ subject: { kind: "user" as const, id: member.userId }, role: driveFileRole[member.role] }));
          const governance = normalizeTeamDriveGovernance(drive.governance);
          if (governance.defaultAudience === "members") {
            entries.push({ subject: { kind: "members" }, role: driveFileRole[governance.defaultAudienceRole] });
          } else if (governance.defaultAudience === "departments" && governance.defaultDepartmentIds.length > 0 && memberships?.departmentMemberUserIds) {
            const deptUsers = new Set<string>();
            for (const deptId of governance.defaultDepartmentIds) {
              for (const uid of await memberships.departmentMemberUserIds(caller.workspace, deptId, true).catch(() => [])) {
                deptUsers.add(uid);
              }
            }
            const audienceRole = driveFileRole[governance.defaultAudienceRole];
            for (const uid of deptUsers) entries.push({ subject: { kind: "user", id: uid }, role: audienceRole });
          }
          return entries;
        },
        async permitsGrant(subject) {
          if (root) return false;
          if (subject.kind !== "user") return drive.settings.allowNonMembers;
          const recipient = (await repository.teamDrives(caller.workspace, subject.id)).find((entry) => entry.id === drive.id);
          if (!recipient || recipient.removed) return false;
          const organization = memberships ? (await memberships.of(subject.id)).find((entry) => entry.id === caller.workspace) : undefined;
          const account = !organization ? await serviceAccounts?.of(subject.id) : undefined;
          const recipientContext: ExecutionContext | undefined = organization
            ? { workspace: caller.workspace, actor: { id: subject.id, name: subject.id, kind: "person" }, role: organization.role, scopes: [], channel: "page", requestId: "" }
            : account?.active && account.workspace === caller.workspace
              ? { workspace: caller.workspace, actor: { id: subject.id, name: account.name, kind: "service" }, role: "guest", scopes: [], channel: "page", requestId: "" }
              : undefined;
          const recipientRole = recipientContext
            ? await resolveEffectiveDriveRole(recipient, recipientContext, memberships)
            : recipient.role;
          if (!recipientRole && !drive.settings.allowNonMembers) return false;
          if (drive.settings.allowGuests || !memberships) return true;
          if (organization) return organization.role !== "guest";
          // Nobody's member, a service account of this organization is still one of its own; one of another is not.
          return Boolean(account?.active && account.workspace === caller.workspace);
        },
      };
    });
  }

  authorization?.register({
    type: FILE,
    reviewActions: actions,
    async reviewCatalog(context, id, departments) {
      const { workspace, actor } = context;
      const catalog = await repository.catalog(workspace, id ? [id] : undefined);
      const names = new Map(catalog.map(file => [file.id, file.name]));
      const all = await placements({ workspace, user: actor.id, context }, catalog, repository, !id, departments);
      if (!id) return { placements: all, names };
      const placement = all.get(id);
      return { placements: new Map(placement ? [[id, placement]] : []), names, readerIndependent: !placement?.boundary && !placement?.restrictions };
    },
    async resolve(workspace, ids, context) {
      const all = await placements({ workspace, user: context.actor.id, context }, await repository.catalog(workspace, ids));
      return new Map(ids.filter((id) => all.has(id)).map((id) => [id, all.get(id)!]));
    },
  });
  authorization?.registerSearchTokens?.(FILE, async ({ workspace, id }) => {
    const catalog = await repository.catalog(workspace, [id]);
    const byId = new Map(catalog.map(file => [file.id, file]));
    const file = byId.get(id);
    if (!file) return;
    const parents = parentsOf(byId, file);
    const root = [file, ...parents].find(entry => entry.kind === "project");
    const allow = !root || file.source ? ["user:" + file.owner] : ["drive:" + root.id];
    if (root && !file.source) {
      const drive = (await repository.teamDrives(workspace, file.owner)).find(entry => entry.id === root.id);
      // A creator's default management role can be revoked. The live check resolves any removed defaults.
      if (drive?.settings.creatorsManage) for (const entry of [file, ...parents]) if (entry !== root) allow.push("user:" + entry.owner);
    }
    const attached = await repository.fileLabels(workspace, id);
    const labels = attached.map(row => "label:" + row.labelId.toLowerCase());
    if (attached.length) {
      const definitions = await repository.labelDefinitions(workspace, true);
      for (const definition of definitions) {
        if (attached.some(row => row.labelId === definition.id)) labels.push("label:" + definition.name.toLowerCase());
      }
    }
    return { allow, labels, parents: parents.map(entry => entry.id) };
  });
  authorization?.registerSearchMemberships?.(async context => {
    const drives = await repository.teamDrives(context.workspace, context.actor.id);
    const tokens: string[] = [];
    let departments: Promise<string[]> | undefined;
    const chain = () => departments ??= memberships?.departmentChain?.(context.workspace, { user: context.actor.id }) ?? Promise.resolve([]);
    for (const drive of drives) {
      if (await resolveEffectiveDriveRole(drive, context, memberships, chain)) tokens.push("drive:" + drive.id);
    }
    return tokens;
  });
  const unknown = () => new WorkspaceError("not_found", "There is no such file, or it has not been shared with you.");

  /** What the caller reaches of a catalog. */
  async function reach(caller: Caller, catalog: OwnedFile[], situated?: Map<string, Placement>): Promise<Map<string, Reach>> {
    const where = situated ?? await placements(caller, catalog);
    if (authorization && caller.context) return authorization.reach(caller.context, FILE, where);
    const reached = new Map<string, Reach>();
    for (const [id, { owner, boundary }] of where) {
      if (!boundary) {
        if (owner === caller.user) reached.set(id, { role: "manager", owner: true, capabilities: everything });
        continue;
      }
      if (!boundary.role || boundary.hidden) continue;
      const capabilities = Object.fromEntries(Object.entries(capabilityOf).map(([name, action]) => {
        const key = settingOf(action);
        const minimum = key ? higher(accessSettings[key].default, boundary.floors?.[key]) : fixedRole[action];
        return [name, boundary.actions?.[action] ?? atLeast(boundary.role, minimum ?? "manager")];
      })) as unknown as FileCapabilities;
      reached.set(id, { role: boundary.role, owner: false, capabilities });
    }
    return reached;
  }

  /** Which files of a catalog are under a protected place (EN2): their names show, their previews do not. */
  async function shieldedAmong(caller: Caller, situated: Map<string, Placement>) {
    return authorization?.protectedAmong ? authorization.protectedAmong(caller.workspace, FILE, situated) : new Set<string>();
  }

  async function personalMarks(caller: Caller, catalog: OwnedFile[], id?: string) {
    const marks: Record<string, FileMark & { firstDaySample?: true }> = await repository.marks(caller.workspace, caller.user);
    const ownedNative = (file: OwnedFile) => file.owner === caller.user && (file.kind === "doc" || file.kind === "sheet");
    if (!catalog.some(file => (!id || file.id === id) && ownedNative(file))) return marks;
    const pair = await repository.firstDayPair(caller.workspace, caller.user);
    if (!pair || await repository.firstDayWithdrawn(caller.workspace, caller.user)) return marks;
    for (const file of firstDayOriginals(catalog, caller.user, pair)) {
      marks[file.id] = { ...marks[file.id], firstDaySample: true };
    }
    return marks;
  }

  function viewOf(caller: Caller, file: OwnedFile, reached: Map<string, Reach>, marks: Record<string, FileMark>, situated: Map<string, Placement>, byId: Map<string, OwnedFile>,
    shielded = new Set<string>()): FileView {
    const { owner, ownerName, driveId: _driveId, starred: _starred, openedAt: _openedAt, ...listed } = file;
    // A protected file's first lines are its content: a list names it and holds them back (ENT-024).
    const { preview: _preview, ...bare } = listed;
    const entry = shielded.has(file.id) ? { ...bare, protected: true } : listed;
    const it = reached.get(file.id)!;
    const driveId = file.source ? undefined : situated.get(file.id)?.boundary?.id;
    const driveName = driveId && reached.has(driveId) ? byId.get(driveId)?.name : undefined;
    // A folder the person cannot see is not shown: the file is at the top of what they have (AT-06).
    const parentShown = Boolean(file.parentId && reached.has(file.parentId));
    const shared = !parentShown && (driveId ? file.id !== driveId : owner !== caller.user);
    return {
      ...entry, parentId: parentShown ? file.parentId : null, ...marks[file.id],
      ...(driveId ? { driveId } : {}),
      owner: driveId ? { id: driveId, ...(driveName ? { name: driveName } : {}), me: false }
        : { id: owner, ...(ownerName ? { name: ownerName } : {}), me: owner === caller.user },
      role: it.role, capabilities: it.capabilities, ...(shared ? { shared: true } : {}),
    };
  }

  /** Refuses unless the caller may do the action to the file. */
  async function check(caller: Caller, id: string, action: Action, store = repository) {
    try {
      await decided(caller, id, action, store);
    } catch (error) {
      // The refusal stands either way; for a mounted file it says where the file is kept instead of naming a role.
      if (mountRefusal && isWorkspaceError(error) && error.code === "forbidden") {
        const file = (await store.catalog(caller.workspace, [id])).find((entry) => entry.id === id);
        if (file?.source) throw mountRefusal(file);
      }
      throw error;
    }
  }
  async function decided(caller: Caller, id: string, action: Action, store: FilesRepository) {
    if (!authorization || !caller.context) {
      const catalog = await store.catalog(caller.workspace);
      const granted = (await reach(caller, catalog, await placements(caller, catalog, store, true))).get(id);
      if (!granted) throw unknown();
      const capability = Object.entries(capabilityOf).find(([, mapped]) => mapped === action)?.[0] as keyof FileCapabilities | undefined;
      const allowed = capability ? granted.capabilities[capability]
        : action === "restore" ? granted.capabilities.canTrash : atLeast(granted.role, "editor");
      if (!allowed) throw new WorkspaceError("forbidden", "The shared drive does not allow that action.");
      return;
    }
    await authorization.check(caller.context, fileRef(caller.workspace, id), action);
  }

  /**
   * Refuses a file's content unless the caller's request comes from a browser approved for every protected place above
   * it, with a fresh proof (EN2, decision 0044). Asked after `check` on every way content leaves: the page's routes,
   * the documents port, the index, the editors' collaboration. Without the authorization service nothing is protected.
   *
   * An `export` is a whole copy that leaves as a document of its own, so it needs every protected part passed too
   * (`partsPassed`): a copy in the workspace, a template, a translation, a file downloaded or exported, a file forwarded.
   */
  async function guard(caller: Caller, id: string, use: ContentUse) {
    await approved(caller, id, use);
    if (use === "export") await partsPassed(caller, id);
  }
  async function approved(caller: Caller, id: string, use: ContentUse) {
    if (!authorization?.protect) return;
    const context = caller.context ?? { workspace: caller.workspace, actor: { id: caller.user, name: caller.user, kind: "system" as const }, scopes: [], channel: "page" as const, requestId: "" };
    await authorization.protect(context, fileRef(caller.workspace, id), use);
  }

  /**
   * Refuses a whole copy of a file with protected parts the caller does not pass (PP1, the owner's decision 4 of
   * 2026-12-11): strict wins over the file's own `duplicate`. The refusal names the parts, and the caller may ask for
   * access to each of them (office.part.request). The owner, and whoever passes every
   * part, copies as before. New content for the whole file (`replace`) changes its protected parts too, and is refused
   * the same way: a document is changed in its editor, where each part is kept.
   */
  async function partsPassed(caller: Caller, id: string, what: "copy" | "replace" = "copy") {
    if (!authorization?.unpassedParts || !caller.context) return;
    const unpassed = await authorization.unpassedParts(caller.context, fileRef(caller.workspace, id));
    if (!unpassed.length) return;
    const names = unpassed.map((part) => part.name ? `"${part.name}"` : "a protected part").join(", ");
    const detail: PartsRefusal = { parts: unpassed.map((part) => ({ type: part.type, id: part.id, parent: part.parent, name: part.name, kind: part.kind })) };
    throw new WorkspaceError("forbidden", `${what === "copy" ? "A copy would take protected parts you may not change out of their protection" : "The file has protected parts you may not change, and its content is replaced as a whole here"}: ${names}. Ask for access to it.`, {
      detail: detail as unknown as Record<string, never>, hint: "Ask for access to each part with office.part.request, then try again.", hintCapabilities: ["office.part.request"],
    });
  }
  /** Which files of a catalog are under a protected place, whoever asks: one read of the protections for all of them. */
  async function protectedIds(workspace: string, catalog: OwnedFile[]) {
    return authorization?.protectedAmong ? authorization.protectedAmong(workspace, FILE, placementsOf(catalog)) : new Set<string>();
  }
  /** Whether a file is under a protected place, whoever asks. */
  async function isProtected(workspace: string, id: string) {
    return Boolean(authorization?.protectedPlaces && (await authorization.protectedPlaces(workspace, fileRef(workspace, id))).length);
  }

  return {
    reach,
    check,
    guard,
    partsPassed,
    isProtected,
    protectedIds,
    /** Whether the content reaches the caller: `guard` as an answer. With `whole` false, for what copies no more than a selection. */
    async reaches(caller: Caller, id: string, use: ContentUse, whole = use === "export") {
      try { await (whole ? guard : approved)(caller, id, use); return true; } catch (error) { if (isWorkspaceError(error) && error.code === "forbidden") return false; throw error; }
    },
    /** The catalog as the caller may see it. */
    async visible(caller: Caller, purpose?: "listing") {
      const context = caller.context;
      // A grant only selects candidates. Resolve placements, current grants,
      // ancestor restrictions and personal marks again on the resulting set.
      // Both calls receive the acting person's original agent restrictions.
      const shared = purpose === "listing" && repository.catalogForReader && authorization && context
        && context.actor.kind === "person" && context.actor.id === caller.user
        ? await (authorization.grantCandidates?.(context, FILE) ?? authorization.sharedWith(context, FILE)) : undefined;
      const catalog = shared && repository.catalogForReader
        ? await repository.catalogForReader(caller.workspace, caller.user, shared)
        : await repository.catalog(caller.workspace);
      // Personal stars and first-day markers do not participate in access decisions.
      const [situated, listingMarks] = shared
        ? await Promise.all([placements(caller, catalog), personalMarks(caller, catalog)])
        : [await placements(caller, catalog, repository, true)];
      const reached = await reach(caller, catalog, situated);
      const marks = listingMarks ?? await personalMarks(caller, catalog);
      const byId = new Map(catalog.map((file) => [file.id, file]));
      const shielded = await shieldedAmong(caller, situated);
      const views = catalog.filter((file) => reached.has(file.id)).map((file) => viewOf(caller, file, reached, marks, situated, byId, shielded));
      // A file in a folder its owner put in Trash goes with the folder, also for whoever does not see the folder.
      const trashedInViews = trashedIds(views);
      const trashedInCatalog = trashedIds(catalog);
      return { catalog, views: views.filter((view) => trashedInViews.has(view.id) === trashedInCatalog.has(view.id)) };
    },
    /** One file as the caller may see it, or `undefined`. */
    async view(caller: Caller, id: string, activeOnly = false) {
      const catalog = await repository.catalog(caller.workspace, [id]);
      const file = catalog.find(entry => entry.id === id);
      if (!file || (activeOnly && isTrashed(catalog, file))) return undefined;
      const situated = await placements(caller, catalog);
      const reached = await reach(caller, catalog, situated);
      if (!reached.has(id)) return undefined;
      const marks = await personalMarks(caller, catalog, id);
      const shielded = await shieldedAmong(caller, situated);
      const byId = new Map(catalog.map((file) => [file.id, file]));
      return viewOf(caller, file, reached, marks, situated, byId, shielded);
    },
    /**
     * Who a move under `parentId` (null: the top of the caller's files) would give the file to, or a higher role on it,
     * as the authorization service counts them (issue #481): read from `store`, so that inside the file transaction it
     * is what the move will do. Throws as `drive.access.get` does where the caller may not list who has access to the
     * file, where it is or where it would be, or to the folder it would go into: the answer says whom that folder gives.
     */
    async gains(caller: Caller, id: string, parentId: string | null, store = repository): Promise<AudienceGain[]> {
      if (!authorization?.gains || !caller.context) return [];
      if (parentId) await check(caller, parentId, "list_access", store);
      const catalog = await store.catalog(caller.workspace);
      const file = catalog.find((entry) => entry.id === id);
      if (!file) throw unknown();
      const before = (await placements(caller, catalog, store, true)).get(id)!;
      // Where it would be: under the folder, and owned as the move owns a file it takes out of a shared drive (moves.ts).
      const moved: OwnedFile = { ...file, parentId };
      const planned = catalog.map((entry) => entry.id === id ? moved : entry);
      if (driveIdOf(catalog, id) && !(parentId && driveIdOf(planned, id))) moved.owner = parentId ? catalog.find((entry) => entry.id === parentId)?.owner ?? caller.user : caller.user;
      const after = (await placements(caller, planned, store, true)).get(id)!;
      return authorization.gains(caller.context, fileRef(caller.workspace, id), before, after);
    },
    /**
     * Rechecks the same permission rules while the file transaction holds the write lock, and then runs `also` there, as
     * a confirmed move holds whom it gives the file to.
     */
    async checkMove(store: FilesRepository, caller: Caller, id: string, parentId: string | null, actions: Action[], also?: () => Promise<void>) {
      const checkBoth = async (current: Caller) => {
        for (const action of actions) await check(current, id, action, store);
        if (parentId) await check(current, parentId, "create_child", store);
        await also?.();
      };
      const context = caller.context;
      if (!context) return checkBoth(caller);
      const directory = context.actor.kind === "system" ? undefined : memberships;
      const scope = authorization ?? directory;
      if (!scope) return checkBoth(caller);
      if (!scope.withTransactionReads) throw new WorkspaceError("unavailable", "The workspace could not check access for this move.");
      return scope.withTransactionReads(async () => {
        if (!directory) return checkBoth(caller);
        // The principal was established before the transaction. Use the current role without widening scopes.
        const role = (await directory.of(caller.user)).find((entry) => entry.id === caller.workspace)?.role;
        if (role) return checkBoth({ ...caller, context: { ...context, role } });
        // The organization's own service account is nobody's member (K6): it passes as a member with its drive role
        // does, on the standing its token was given. SERVICE_ACCOUNTS cannot be asked here, since its store is not
        // one the catalog's transaction may read (SQLite refuses it); identity read the account's state and its
        // organization again when this call began, and its token acts only in that organization, so one of another
        // never gets here as this organization's.
        if (context.actor.kind !== "service" || context.workspace !== caller.workspace) throw unknown();
        await checkBoth(caller);
      });
    },
    async may(caller: Caller, id: string, action: Action) {
      try { await this.check(caller, id, action); return true; } catch { return false; }
    },
    /**
     * Whether the place a file is in lets a subject be given a role on it at all: its shared drive's rule for people who
     * are not members, and its labels'. The grant itself asks the same again; this spares offering what it would refuse.
     */
    async permitsGrant(caller: Caller, id: string, subject: Subject) {
      const placement = (await placements(caller, await repository.catalog(caller.workspace, [id]))).get(id);
      if (!placement) return false;
      for (const line of [placement.restrictions, placement.boundary]) if (line?.permitsGrant && !await line.permitsGrant(subject)) return false;
      return true;
    },
    forget: (workspace: string, ids: string[]) => authorization?.forget(workspace, FILE, ids),
  };
}
export type FilesAccess = ReturnType<typeof filesAccess>;

const subjectSchema: JsonSchema = {
  type: "object", required: ["kind"], additionalProperties: false,
  properties: {
    kind: { type: "string", pattern: "^(user|group|members|[a-z][a-z0-9]*\\.[a-z][a-z0-9]*)$", description: "user, group, members, or a set of people a module keeps, such as chat.conversation (decision 0026)." },
    id: { type: "string", description: "The user's, the group's or the set's id; none for members." },
  },
};
const roleSchema: JsonSchema = { enum: [...roles] };
const accessSchema: JsonSchema = {
  type: "object", required: ["owner", "grants", "settings"],
  properties: {
    owner: { type: "string" },
    grants: { type: "array", items: { type: "object", properties: { subject: subjectSchema, role: roleSchema, inherited: { type: "string", description: "The folder the grant is on, when it comes from one." } } } },
    settings: { type: "array", items: { type: "object", properties: { key: { type: "string" }, value: roleSchema, from: { type: "string" }, where: { type: "string" }, version: { type: "integer" } } } },
  },
};
const explanationSchema: JsonSchema = {
  type: "object", required: ["role", "sources", "actions"],
  properties: { role: { type: ["string", "null"] }, owner: { type: "boolean" }, sources: { type: "array" }, actions: { type: "object" } },
};

/** Sharing as capabilities (design, section 9): the page's Share dialog calls them, and programs may read. */
export function accessCapabilities(authorization: Authorization, hooks?: {
  shared?: (context: ExecutionContext, id: string, recipient: string) => Promise<void>;
  addressBook?: () => AddressBookPort | undefined;
  directory?: () => AddressBookDirectoryPort | undefined;
}): Capability[] {
  const base = { version: 1, module: "drive", execution: "inline" } as const;
  const read = {
    ...base, kind: "query", effect: "none", idempotent: true, openWorld: false, channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] },
    leftOut: { automation: "Not a step of flows: who has access is read to decide what to share, and flows do not share (drive.access.grant says why)." },
  } as const;
  // Writing ones are not offered to programs: an assistant led astray by what a document says must not share it.
  const write = {
    ...base, kind: "command", effect: "write", idempotent: true, openWorld: false, channels: ["http", "cli"], requires: { scopes: ["write"] },
    leftOut: {
      mcp: "Not offered to agents: an assistant led astray by what a document says must not share it. Agents read who has access with drive.access.get.",
      automation: "Not a step of flows: a flow set off by what a document says must not share it. Sharing is changed by people.",
    },
  } as const;
  const id = { type: "string", description: "The id of the file or folder." };
  const subject = (value: { kind: string; id?: string }): Subject => {
    if (value.kind === "members") return { kind: "members" };
    if (!value.id) throw new WorkspaceError("invalid_input", "A user or a group is named by its id.");
    // A set of people a module keeps, such as a Chat conversation, is named <module>.<type> (decision 0026).
    return { kind: value.kind as "user" | "group" | `${string}.${string}`, id: value.id };
  };
  const at = (context: ExecutionContext, file: string) => fileRef(context.workspace, file);
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown, confirmation?: Capability["confirmation"]): Capability =>
    ({ definition, run: run as Capability["run"], ...(confirmation ? { confirmation } : {}) });
  return [
    capability<{ id: string }>({
      ...read, id: "drive.access.get",
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Who has access to a file or folder: its owner, each grant with its role and whether it comes from a folder above, and the file's settings in effect with what limits them.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } }, output: accessSchema,
    }, ({ id: file }, context) => authorization.access(context, at(context, file))),
    capability<{ id: string }>({
      ...read, id: "drive.access.explain",
      acts: [{ act: "read", resource: "drive.file", target: "id" }],
      description: "Why the caller may or may not do each thing to a file: their role, where it comes from (owner, direct, group, everyone in the organization, a folder), and for each action what draws the line.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id } }, output: explanationSchema,
    }, ({ id: file }, context) => authorization.explain(context, at(context, file))),
    capability<{ id: string; subject: { kind: string; id?: string }; role: Role; notify?: boolean }>({
      ...write, id: "drive.access.grant",
      acts: [{ act: "share", resource: "drive.file", target: "id", reaches: ["people"] }],
      description: "Gives a person, a group or everyone in the organization a role on a file or folder, or changes the one they have. Adding people needs the file's setting for adding people; changing someone needs managing; nobody gives more than their own role.",
      input: { type: "object", required: ["id", "subject", "role"], additionalProperties: false, properties: { id, subject: subjectSchema, role: roleSchema, notify: { type: "boolean", description: "Notify a directly shared person in the workspace." } } }, output: accessSchema,
    }, async ({ id: file, subject: who, role, notify }, context) => {
      const granted = await authorization.grant(context, at(context, file), subject(who), role);
      if (who.kind === "user" && who.id) {
        if (notify) await hooks?.shared?.(context, file, who.id);
        const ab = hooks?.addressBook?.();
        const dir = hooks?.directory?.();
        if (ab && dir) {
          const members = await dir.membersById(context.workspace, [who.id]).catch(() => undefined);
          const target = members?.get(who.id);
          if (target?.email) {
            await ab.recordInteraction(context, { people: [{ email: target.email, name: target.name }], source: "drive" }).catch(() => undefined);
          }
        }
      }
      return granted;
    },
      // What sharing does now, for its confirmation (AGP-031): whom it gives the role to and over what they hold
      // already, and the file's owner, read as they are at this moment. A group is named, not listed by its members.
      async (input, context) => {
        const who = input.subject as { kind: string; id?: string };
        const list = await authorization.access(context, at(context, String(input.id)));
        const current = list.grants.find((grant) => !grant.inherited && grant.subject.kind === who.kind && (grant.subject as { id?: string }).id === who.id)?.role ?? null;
        return {
          shown: { audience: who.kind === "members" ? "everyone in the organization" : `${who.kind} ${who.id}`, ...(who.kind === "user" && who.id ? { guests: [who.id] } : {}) },
          bound: { role: input.role, current, owner: list.owner },
        };
      }),
    capability<{ id: string; subject: { kind: string; id?: string } }>({
      ...write, id: "drive.access.revoke",
      acts: [{ act: "revoke", resource: "drive.file", target: "id" }],
      description: "Removes a grant given on the file itself. A grant on a folder above stays; remove it there. Needs managing, except for one's own.",
      input: { type: "object", required: ["id", "subject"], additionalProperties: false, properties: { id, subject: subjectSchema } }, output: accessSchema,
    }, ({ id: file, subject: who }, context) => authorization.revoke(context, at(context, file), subject(who))),
    capability<{ id: string; key: AccessSetting; value: Role; expectedVersion: number }>({
      ...write, id: "drive.access.settings.update",
      acts: [{ act: "manage_access", resource: "drive.file", target: "id", reaches: ["people"] }],
      description: "Changes a setting of a file or folder: who can see who has access, add people, copy content, take a copy out (download, print, export, duplicate) and comment. Within the folders' ceilings and the organization's policy, against the version it was read at.",
      input: {
        type: "object", required: ["id", "key", "value", "expectedVersion"], additionalProperties: false,
        properties: { id, key: { enum: [...accessSettingKeys] }, value: roleSchema, expectedVersion: { type: "integer", minimum: 0 } },
      },
      output: accessSchema,
    }, ({ id: file, key, value, expectedVersion }, context) => authorization.setSetting(context, at(context, file), key, value, expectedVersion)),
  ];
}

export { actions };
