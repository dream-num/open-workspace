import { AsyncLocalStorage } from "node:async_hooks";
import {
  accessSettings, accessSettingKeys, actions, atLeast, capabilityOf, fixedRole, higher, isModuleSubject, rank, settingOf,
  type AccessExplanation, type AccessSetting, type Action, type FileCapabilities, type Role, type SettingInEffect, type Subject,
} from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { AccessList, Authorization, Placement, Reach, ResourceResolver, SubjectProvider } from "@open-workspace/server-core/authorization";
import { sameSubject, type AccessRepository, type GrantRow, type SettingRow } from "./repository.ts";

/*
 * The decision (docs/design/permissions.md, section 6), for every module that registers a type of resource:
 *
 *   1. the subjects: the caller, their groups, "members" unless they are a guest, and the sets of people modules keep
 *      that they are in, such as Chat's conversations (decision 0026), each with the highest role it may give them.
 *      A service account is only itself (decision 0056): what is shared with every member was not given to it by
 *      name, whatever role its organization lets it hold;
 *   2. the role: manager for the owner, else the highest any subject has on the resource or a folder above it;
 *      none, and the answer is that there is no such resource;
 *   3. the line: the action's fixed role, or the strictest of the setting on the resource, on the folders above it
 *      and the organization's floor;
 *   4. allowed when the role reaches the line.
 *
 * Deleting for good is the owner's. Giving access never goes above the giver's own role, and changing or removing
 * someone else's is managing (AUTH-05).
 *
 * The organization's owners and administrators manage any resource of theirs from Admin without a role on it (W13,
 * docs/design/permissions.md, section 5): they see who has access and the settings, change and lock a setting within
 * the folders' ceilings and the policy, and give or take roles. None of it lets them open the resource.
 */

/** The organization's policy: the lowest role each setting may be put to, and whether files may be shared with every member. */
export interface AccessPolicy {
  floors: Partial<Record<AccessSetting, Role>>;
  shareWithMembers: boolean;
}

export interface AuthorizationOptions {
  repository: AccessRepository;
  groupsOf(workspace: string, userId: string): Promise<string[]>;
  /** Whether someone is a member of the organization at all, for a grant that names them. */
  isMember(workspace: string, userId: string): Promise<boolean>;
  /**
   * Whether an id is a service account of the organization (decision 0056), which a grant may name as it names a
   * member: a service account is nobody's member and has only what it is given by name. Absent: there are none.
   */
  isServiceAccount?(workspace: string, id: string): Promise<boolean>;
  policy(workspace: string): Promise<AccessPolicy>;
  /** Told after a grant or a setting changed, inside its transaction. */
  changed?(context: ExecutionContext, resource: ResourceRef, change: Record<string, unknown>): Promise<void>;
  now?(): number;
}

const verbs: Partial<Record<Action, string>> = {
  read: "Opening it", comment: "Commenting", edit: "Changing it", create_child: "Adding to it", move: "Moving it", trash: "Putting it in Trash",
  restore: "Bringing it back", delete: "Deleting it for good", list_access: "Seeing who has access", share: "Adding people",
  manage_access: "Changing who has access", copy: "Copying from it", duplicate: "Making a copy", print: "Printing it", download: "Downloading it",
  export: "Exporting it", read_history: "Seeing its versions", restore_version: "Restoring a version",
};
const article = (role: Role) => `${/^[aeiou]/.test(role) ? "an" : "a"} ${role}`;
// Keep removals of default grants apart from the grants that confer a role.
const removedDefaults = (type: string) => `${type}/removed-default-grants`;

export function createAuthorization(options: AuthorizationOptions): Authorization {
  const { repository } = options;
  const now = options.now ?? Date.now;
  const resolvers = new Map<string, ResourceResolver>();
  const transactionReads = new AsyncLocalStorage<true>();
  const readInTransaction = repository.withTransactionReads?.bind(repository);
  const subjectProviders = new Map<string, SubjectProvider>();
  const unknown = () => new WorkspaceError("not_found", "There is no such file, or it has not been shared with you.");

  const resolver = (type: string) => {
    const found = resolvers.get(type);
    if (!found) throw new WorkspaceError("unsupported", `Nothing here decides access to ${type}.`);
    return found;
  };

  async function subjectsOf(context: ExecutionContext): Promise<Subject[]> {
    return (await subjectsWithCeilings(context)).subjects;
  }
  /** The caller's subjects, and the highest role a grant to each module's subject may give them. */
  async function subjectsWithCeilings(context: ExecutionContext, kinds?: ReadonlySet<Subject["kind"]>): Promise<{ subjects: Subject[]; ceilings: Map<string, Role> }> {
    const ceilings = new Map<string, Role>();
    if (context.actor.kind === "system") return { subjects: [], ceilings };
    // A service account has what it was given by name and nothing else: no group, no set of people, not "members".
    if (context.actor.kind === "service") return { subjects: [{ kind: "user", id: context.actor.id }], ceilings };
    let groups: string[] = [];
    if (!kinds || kinds.has("group")) {
      const lookup = options.groupsOf(context.workspace, context.actor.id);
      groups = await (transactionReads.getStore() ? lookup : lookup.catch(() => []));
    }
    const provided: Subject[] = [];
    for (const provider of subjectProviders.values()) {
      if (kinds && !kinds.has(provider.kind)) continue;
      const lookup = provider.of(context.workspace, context.actor.id, context);
      const memberships = await (transactionReads.getStore() ? lookup : lookup.catch(() => []));
      for (const { id, ceiling } of memberships) {
        provided.push({ kind: provider.kind, id });
        if (ceiling) ceilings.set(`${provider.kind}:${id}`, ceiling);
      }
    }
    return {
      subjects: [{ kind: "user", id: context.actor.id }, ...groups.map((id): Subject => ({ kind: "group", id })),
        ...(context.role && context.role !== "guest" ? [{ kind: "members" } as Subject] : []), ...provided],
      ceilings,
    };
  }

  /** What is needed to decide about some resources: their grants and settings, and those of every folder above them. */
  async function loaded(context: ExecutionContext, type: string, placements: Map<string, Placement>, matchGrantedSubjects = false) {
    const ids = [...new Set([...placements.keys(), ...[...placements.values()].flatMap((placement) => placement.parents)])];
    const defaultIds = [...new Set([...placements.values()].flatMap(({ boundary }) =>
      boundary?.creatorsManage ? boundary.creators?.map(({ resource }) => resource) ?? [] : []))];
    const grantsForResources = repository.grants(context.workspace, type, ids);
    // An ordinary read only needs memberships for subjects named on this resource or one of its parents.
    const memberships = matchGrantedSubjects
      ? grantsForResources.then(rows => subjectsWithCeilings(context, new Set(rows.map(row => row.subject.kind))))
      : subjectsWithCeilings(context);
    const [grants, settings, { subjects, ceilings }, policy, removed] = await Promise.all([
      grantsForResources, repository.settings(context.workspace, type, ids), memberships, options.policy(context.workspace),
      defaultIds.length ? repository.grants(context.workspace, removedDefaults(type), defaultIds) : [],
    ]);
    const byResource = <T extends { resource: string }>(rows: T[]) => {
      const map = new Map<string, T[]>();
      for (const row of rows) map.set(row.resource, [...map.get(row.resource) ?? [], row]);
      return map;
    };
    return { grants: byResource(grants), settings: byResource(settings), subjects, ceilings, policy, removed: byResource(removed), type };
  }
  type Loaded = Awaited<ReturnType<typeof loaded>>;

  function grantsAt(id: string, placement: Placement, data: Loaded): GrantRow[] {
    const explicit = data.grants.get(id) ?? [];
    const creator = placement.boundary?.creatorsManage && placement.boundary.creators?.find((entry) => entry.resource === id);
    if (!creator) return explicit;
    const subject: Subject = { kind: "user", id: creator.user };
    if (explicit.some((grant) => sameSubject(subject, grant.subject)) ||
        data.removed.get(id)?.some((grant) => sameSubject(subject, grant.subject))) return explicit;
    return [...explicit, { type: data.type, resource: id, subject, role: "manager", grantedBy: creator.user, grantedAt: creator.createdAt }];
  }

  function roleOf(context: ExecutionContext, id: string, placement: Placement, data: Loaded) {
    const sources: AccessExplanation["sources"] = [];
    const { boundary } = placement;
    if (boundary?.hidden) return { role: undefined, owner: false, sources };
    const owner = !boundary && placement.owner === context.actor.id;
    if (owner) sources.push({ via: "owner", on: id, role: "manager" });
    if (boundary?.role) sources.push({ via: "drive", on: boundary.id, role: boundary.role });
    for (const on of [id, ...placement.parents]) {
      for (const grant of grantsAt(on, placement, data)) {
        if (!data.subjects.some((subject) => sameSubject(subject, grant.subject))) continue;
        const via = on !== id ? "folder" : grant.subject.kind === "user" ? "direct" : grant.subject.kind === "group" || isModuleSubject(grant.subject) ? "group" : "members";
        // A set a module keeps may give a person less than the grant says, as a conversation gives a guest (CHAT-065).
        const ceiling = isModuleSubject(grant.subject) ? data.ceilings.get(`${grant.subject.kind}:${grant.subject.id}`) : undefined;
        sources.push({ via, on, role: ceiling && rank(ceiling) < rank(grant.role) ? ceiling : grant.role, subject: grant.subject });
      }
    }
    const role = sources.reduce<Role | undefined>((best, source) => higher(best, source.role), undefined);
    return { role, owner, sources };
  }

  /** Where the line of a setting is drawn on a resource, and what draws it. */
  function settingInEffect(key: AccessSetting, id: string, placement: Placement, data: Loaded): SettingInEffect {
    const definition = accessSettings[key];
    const own = data.settings.get(id)?.find((setting) => setting.key === key);
    let value: Role = own?.value ?? definition.default;
    let from: SettingInEffect["from"] = own ? "document" : "default";
    let where: string | undefined;
    let ceiling: Role = definition.choices[0];
    let ceilingAt: string | undefined;
    for (const parent of placement.parents) {
      const set = data.settings.get(parent)?.find((setting) => setting.key === key);
      if (set && rank(set.value) > rank(ceiling)) { ceiling = set.value; ceilingAt = parent; }
    }
    if (rank(ceiling) > rank(value)) { value = ceiling; from = "folder"; where = ceilingAt; }
    const driveFloor = placement.boundary?.floors?.[key];
    if (driveFloor && rank(driveFloor) > rank(value)) { value = driveFloor; from = "drive"; where = placement.boundary!.id; }
    const floor = data.policy.floors[key];
    if (floor && rank(floor) > rank(value)) { value = floor; from = "policy"; where = undefined; }
    return {
      key, value, from, ...(where ? { where } : {}), ...(own ? { own: own.value } : {}), version: own?.version ?? 0,
      ...(own?.byAdministrator ? { byAdministrator: { id: own.changedBy, at: own.changedAt } } : {}), ...(own?.lock ? { locked: own.lock } : {}),
      choices: definition.choices.map((choice) => {
        const excludedBy = rank(choice) < rank(floor) ? "policy"
          : rank(choice) < rank(driveFloor) ? "drive"
          : rank(choice) < rank(ceiling) ? "folder" : undefined;
        return { value: choice, available: !excludedBy, ...(excludedBy ? { excludedBy } : {}) };
      }),
    };
  }

  function decide(context: ExecutionContext, id: string, placement: Placement, data: Loaded) {
    const { role, owner, sources } = roleOf(context, id, placement, data);
    const answers = {} as AccessExplanation["actions"];
    for (const action of actions) {
      if (!role) { answers[action] = { allowed: false, limitedBy: { kind: "role", needs: "viewer" } }; continue; }
      const boundary = placement.boundary;
      const override = boundary?.actions?.[action];
      if (override !== undefined) {
        answers[action] = override ? { allowed: true } : { allowed: false, limitedBy: { kind: "drive", where: boundary!.id } };
        continue;
      }
      if (action === "delete" && !owner) { answers[action] = { allowed: false, limitedBy: { kind: "role", needs: "manager" } }; continue; }
      const fixed = fixedRole[action];
      if (fixed) { answers[action] = atLeast(role, fixed) ? { allowed: true } : { allowed: false, limitedBy: { kind: "role", needs: fixed } }; continue; }
      const key = settingOf(action)!;
      // Managers do what any setting allows; a setting moves the line among the others.
      const line = settingInEffect(key, id, placement, data);
      if (atLeast(role, line.value) || role === "manager") { answers[action] = { allowed: true }; continue; }
      answers[action] = { allowed: false, limitedBy: { kind: line.from === "policy" || line.from === "drive" ? line.from : "setting", setting: key, ...(line.where ? { where: line.where } : {}), needs: line.value } };
    }
    return { role, owner, sources, answers };
  }

  /** The setting in effect, once the value asked for was found to be one it may take there. */
  function chosen(key: AccessSetting, value: Role, id: string, placement: Placement, data: Loaded) {
    const definition = accessSettings[key];
    if (!definition) throw new WorkspaceError("invalid_input", `${key} is not a setting of a file.`);
    const line = settingInEffect(key, id, placement, data);
    const choice = line.choices.find((entry) => entry.value === value);
    if (!choice) throw new WorkspaceError("invalid_input", `${key} is one of ${definition.choices.join(", ")}.`);
    if (!choice.available) {
      if (choice.excludedBy === "policy") throw new WorkspaceError("forbidden", "Your organization's policy does not allow that here.");
      if (choice.excludedBy === "drive") throw new WorkspaceError("forbidden", "The project's policy does not allow that.");
      throw new WorkspaceError("forbidden", "The folder this is in does not allow that.");
    }
    return line;
  }

  /** Stores a setting against the version it was read at, and says so. */
  async function stored(context: ExecutionContext, resource: ResourceRef, setting: { key: AccessSetting; value: Role; expectedVersion: number; byAdministrator?: boolean; lock?: SettingRow["lock"] },
    change: Record<string, unknown>) {
    const { expectedVersion, ...row } = setting;
    const done = await repository.atomically(async (store) => {
      const put = await store.putSetting(context.workspace, { type: resource.type, resource: resource.id, ...row, changedBy: context.actor.id, changedAt: now() }, expectedVersion);
      if (put) await options.changed?.(context, resource, change);
      return put;
    });
    if (!done) throw new WorkspaceError("conflict", "Someone changed this setting after you opened it. Reload to see their change.");
  }

  const capabilitiesOf = (answers: AccessExplanation["actions"]) =>
    Object.fromEntries(Object.entries(capabilityOf).map(([name, action]) => [name, answers[action].allowed])) as unknown as FileCapabilities;

  async function one(context: ExecutionContext, resource: ResourceRef, matchGrantedSubjects = false) {
    if (resource.workspace !== context.workspace) throw unknown();
    const placement = (await resolver(resource.type).resolve(context.workspace, [resource.id], context)).get(resource.id);
    if (!placement) throw unknown();
    const placements = new Map([[resource.id, placement]]);
    const data = await loaded(context, resource.type, placements, matchGrantedSubjects);
    return { placement, data, decision: decide(context, resource.id, placement, data) };
  }

  function refusal(action: Action, limited: NonNullable<AccessExplanation["actions"][Action]["limitedBy"]>) {
    const verb = verbs[action] ?? "That";
    if (limited.kind === "role") return new WorkspaceError("forbidden", action === "delete" ? `${verb} is for its owner.` : `${verb} needs ${article(limited.needs ?? "manager")}'s access.`);
    if (limited.kind === "drive" && !limited.needs) return new WorkspaceError("forbidden", `${verb} is restricted by its project.`);
    const by = limited.kind === "policy" ? "your organization's policy" : limited.kind === "drive" ? "its project"
      : limited.where ? "the folder it is in" : "its settings";
    return new WorkspaceError("forbidden", `${verb} is limited to ${limited.needs}s and above by ${by}.`);
  }

  async function accessList(context: ExecutionContext, resource: ResourceRef, placement: Placement, data: Loaded): Promise<AccessList> {
    const grants = [resource.id, ...placement.parents].flatMap((on) => grantsAt(on, placement, data).map((grant: GrantRow) => ({
      resource: { workspace: context.workspace, type: resource.type, id: on }, subject: grant.subject, role: grant.role, grantedBy: grant.grantedBy, grantedAt: grant.grantedAt,
      ...(on !== resource.id ? { inherited: on } : {}),
    })));
    return { owner: placement.owner, grants, settings: accessSettingKeys.map((key) => settingInEffect(key, resource.id, placement, data)) };
  }

  async function reload(context: ExecutionContext, resource: ResourceRef) {
    const { placement, data } = await one(context, resource);
    return accessList(context, resource, placement, data);
  }

  /** For Admin: the resource as it is, whoever the administrator is to it. */
  async function administered(context: ExecutionContext, resource: ResourceRef) {
    if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's owners and administrators manage its files from Admin.");
    if (resource.workspace !== context.workspace) throw new WorkspaceError("not_found", "There is no such file in this organization.");
    const placement = (await resolver(resource.type).resolve(context.workspace, [resource.id], context)).get(resource.id);
    if (!placement) throw new WorkspaceError("not_found", "There is no such file in this organization.");
    const data = await loaded(context, resource.type, new Map([[resource.id, placement]]));
    return { placement, data, list: () => accessList(context, resource, placement, data) };
  }

  /** Checks a grant as the rules have it, whoever gives it. */
  async function grantable(context: ExecutionContext, placement: Placement, subject: Subject) {
    if (!placement.boundary && subject.kind === "user" && subject.id === placement.owner) throw new WorkspaceError("conflict", "That is the file's owner, who has every access already.");
    if (subject.kind === "members" && !(await options.policy(context.workspace)).shareWithMembers) throw new WorkspaceError("forbidden", "Your organization does not let files be shared with all of its members.");
    if (subject.kind === "user" && !await options.isMember(context.workspace, subject.id) && !await options.isServiceAccount?.(context.workspace, subject.id)) {
      throw new WorkspaceError("invalid_input", "That person is not in this organization. Invite them to the organization first.");
    }
    if (isModuleSubject(subject)) {
      const provider = subjectProviders.get(subject.kind);
      if (!provider || !await provider.exists(context.workspace, subject.id)) throw new WorkspaceError("invalid_input", "There is no such group of people to share with.");
    }
    if (placement.boundary?.permitsGrant && !await placement.boundary.permitsGrant(subject)) throw new WorkspaceError("forbidden", "The project's policy does not allow that sharing.");
  }

  async function removeGrant(store: AccessRepository, context: ExecutionContext, resource: ResourceRef, subject: Subject, placement: Placement) {
    await store.removeGrant(context.workspace, resource.type, resource.id, subject);
    if (subject.kind !== "user") return;
    if (!placement.boundary?.creators?.some((entry) => entry.resource === resource.id && entry.user === subject.id)) return;
    await store.putGrant(context.workspace, {
      type: removedDefaults(resource.type), resource: resource.id, subject, role: "manager", grantedBy: context.actor.id, grantedAt: now(),
    });
  }

  return {
    withTransactionReads: readInTransaction && ((work) => readInTransaction(() => transactionReads.run(true, work))),
    register(found) {
      if (resolvers.has(found.type)) throw new Error(`Two modules decide access to ${found.type}.`);
      resolvers.set(found.type, found);
    },
    registerSubjects(provider) {
      if (!isModuleSubject({ kind: provider.kind, id: "" })) throw new Error(`A module's subjects are named <module>.<type>, not ${provider.kind}.`);
      if (subjectProviders.has(provider.kind)) throw new Error(`Two modules provide the subjects ${provider.kind}.`);
      subjectProviders.set(provider.kind, provider);
    },
    async check(context, resource, action) {
      const { decision } = await one(context, resource, action === "read" && !transactionReads.getStore());
      if (!decision.role) throw unknown();
      const answer = decision.answers[action];
      if (!answer.allowed) throw refusal(action, answer.limitedBy!);
      return { role: decision.role, owner: decision.owner, capabilities: capabilitiesOf(decision.answers) };
    },
    async reach(context, type, placements) {
      const data = await loaded(context, type, placements);
      const reached = new Map<string, Reach>();
      for (const [id, placement] of placements) {
        const decision = decide(context, id, placement, data);
        if (decision.role) reached.set(id, { role: decision.role, owner: decision.owner, capabilities: capabilitiesOf(decision.answers) });
      }
      return reached;
    },
    async explain(context, resource) {
      const { decision } = await one(context, resource);
      if (!decision.role) throw unknown();
      return { role: decision.role, owner: decision.owner, sources: decision.sources, actions: decision.answers };
    },
    async access(context, resource) {
      const { placement, data, decision } = await one(context, resource);
      if (!decision.role) throw unknown();
      if (!decision.answers.list_access.allowed) throw refusal("list_access", decision.answers.list_access.limitedBy!);
      return accessList(context, resource, placement, data);
    },
    async checkPublication(context, source, audiences) {
      const from = await one(context, source);
      if (!from.decision.role) throw unknown();
      for (const action of ["read", "export", "share"] as const) {
        if (!from.decision.answers[action].allowed) throw refusal(action, from.decision.answers[action].limitedBy!);
      }
      const subjects = new Map<string, Subject>();
      const add = (subject: Subject) => { subjects.set(subject.kind === "members" ? "members" : `${subject.kind}:${subject.id}`, subject); };
      for (const resource of audiences) {
        const { placement, data } = await one(context, resource);
        if (!placement.boundary) add({ kind: "user", id: placement.owner });
        // Membership of a different shared Drive can extend to anyone in this organization. Direct grants may add others.
        if (placement.boundary?.permitsGrant && placement.boundary.id !== from.placement.boundary?.id) add({ kind: "members" });
        for (const id of [resource.id, ...placement.parents]) {
          for (const grant of grantsAt(id, placement, data)) add(grant.subject);
        }
      }
      for (const subject of subjects.values()) {
        if (!from.placement.boundary && subject.kind === "user" && subject.id === from.placement.owner) continue;
        await grantable(context, from.placement, subject);
      }
    },
    async grant(context, resource, subject, role) {
      const { placement, data, decision } = await one(context, resource);
      if (!decision.role) throw unknown();
      if (!decision.answers.share.allowed) throw refusal("share", decision.answers.share.limitedBy!);
      if (rank(role) > rank(decision.role)) throw new WorkspaceError("forbidden", `You can give at most the access you have yourself: ${decision.role}.`);
      await grantable(context, placement, subject);
      const there = grantsAt(resource.id, placement, data).find((grant) => sameSubject(grant.subject, subject));
      // Adding people is sharing; changing someone who is there already is managing.
      if (there && there.role !== role && !decision.answers.manage_access.allowed) throw refusal("manage_access", decision.answers.manage_access.limitedBy!);
      await repository.atomically(async (store) => {
        await store.putGrant(context.workspace, { type: resource.type, resource: resource.id, subject, role, grantedBy: context.actor.id, grantedAt: now() });
        await options.changed?.(context, resource, { subject, role });
      });
      return reload(context, resource);
    },
    async revoke(context, resource, subject) {
      const { placement, decision } = await one(context, resource);
      if (!decision.role) throw unknown();
      const leaving = subject.kind === "user" && subject.id === context.actor.id;
      if (!leaving && !decision.answers.manage_access.allowed) throw refusal("manage_access", decision.answers.manage_access.limitedBy!);
      await repository.atomically(async (store) => {
        await removeGrant(store, context, resource, subject, placement);
        await options.changed?.(context, resource, { subject, removed: true });
      });
      // Someone who left may see nothing of it any more.
      return leaving ? { owner: "", grants: [], settings: [] } : reload(context, resource);
    },
    async setSetting(context, resource, key, value, expectedVersion) {
      const { placement, data, decision } = await one(context, resource);
      if (!decision.role) throw unknown();
      if (!decision.answers.manage_access.allowed) throw refusal("manage_access", decision.answers.manage_access.limitedBy!);
      const line = chosen(key, value, resource.id, placement, data);
      if (line.locked) throw new WorkspaceError("forbidden", `An administrator locked this setting: ${line.locked.reason}`);
      await stored(context, resource, { key, value, expectedVersion }, { setting: key, value });
      return reload(context, resource);
    },
    async administer(context, resource) {
      return (await administered(context, resource)).list();
    },
    async administerSetting(context, resource, key, value, expectedVersion, lock) {
      const { placement, data } = await administered(context, resource);
      const line = chosen(key, value, resource.id, placement, data);
      if (typeof lock === "string" && !lock.trim()) throw new WorkspaceError("invalid_input", "A lock says why, for the file's managers to read.");
      const kept = lock === undefined ? line.locked : lock === null ? undefined : { reason: lock.trim(), by: context.actor.id, at: now() };
      await stored(context, resource, { key, value, expectedVersion, byAdministrator: true, ...(kept ? { lock: kept } : {}) },
        { setting: key, value, byAdministrator: true, locked: Boolean(kept) });
      return (await administered(context, resource)).list();
    },
    async administerGrant(context, resource, subject, role) {
      const { placement } = await administered(context, resource);
      await grantable(context, placement, subject);
      await repository.atomically(async (store) => {
        await store.putGrant(context.workspace, { type: resource.type, resource: resource.id, subject, role, grantedBy: context.actor.id, grantedAt: now() });
        await options.changed?.(context, resource, { subject, role, byAdministrator: true });
      });
      return (await administered(context, resource)).list();
    },
    async administerRevoke(context, resource, subject) {
      const { placement } = await administered(context, resource);
      await repository.atomically(async (store) => {
        await removeGrant(store, context, resource, subject, placement);
        await options.changed?.(context, resource, { subject, removed: true, byAdministrator: true });
      });
      return (await administered(context, resource)).list();
    },
    async grantedTo(context, subject) {
      if (!administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's owners and administrators see what a subject was given.");
      // The removals of default grants are kept under a type of their own and give nothing.
      return (await repository.grantsOf(context.workspace, subject)).filter((grant) => !grant.type.includes("/"))
        .map((grant) => ({ type: grant.type, id: grant.resource, role: grant.role }));
    },
    async sharedWith(context, type) {
      const subjects = await subjectsOf(context);
      if (!subjects.length) return [];
      const ids = await repository.granted(context.workspace, type, subjects);
      if (!ids.length) return [];
      const placements = await resolver(type).resolve(context.workspace, ids, context);
      return ids.filter((id) => placements.has(id) && !placements.get(id)!.boundary?.hidden);
    },
    forget: (workspace, type, ids) => repository.atomically(async (store) => {
      await store.forget(workspace, type, ids);
      await store.forget(workspace, removedDefaults(type), ids);
    }),
  };
}

export type { SettingRow };
