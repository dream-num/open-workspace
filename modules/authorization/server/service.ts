import {
  accessSettings, accessSettingKeys, actions, atLeast, capabilityOf, fixedRole, higher, rank, settingOf,
  type AccessExplanation, type AccessSetting, type Action, type FileCapabilities, type Role, type SettingInEffect, type Subject,
} from "@open-workspace/core/access";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { AccessList, Authorization, Placement, Reach, ResourceResolver } from "@open-workspace/server-core/authorization";
import { sameSubject, type AccessRepository, type GrantRow, type SettingRow } from "./repository.ts";

/*
 * The decision (docs/design/permissions.md, section 6), for every module that registers a type of resource:
 *
 *   1. the subjects: the caller, their groups, and "members" unless they are a guest;
 *   2. the role: manager for the owner, else the highest any subject has on the resource or a folder above it;
 *      none, and the answer is that there is no such resource;
 *   3. the line: the action's fixed role, or the strictest of the setting on the resource, on the folders above it
 *      and the organization's floor;
 *   4. allowed when the role reaches the line.
 *
 * Deleting for good is the owner's. Giving access never goes above the giver's own role, and changing or removing
 * someone else's is managing (AUTH-05).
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

export function createAuthorization(options: AuthorizationOptions): Authorization {
  const { repository } = options;
  const now = options.now ?? Date.now;
  const resolvers = new Map<string, ResourceResolver>();
  const unknown = () => new WorkspaceError("not_found", "There is no such file, or it has not been shared with you.");

  const resolver = (type: string) => {
    const found = resolvers.get(type);
    if (!found) throw new WorkspaceError("unsupported", `Nothing here decides access to ${type}.`);
    return found;
  };

  async function subjectsOf(context: ExecutionContext): Promise<Subject[]> {
    if (context.actor.kind === "system") return [];
    const groups = await options.groupsOf(context.workspace, context.actor.id).catch(() => [] as string[]);
    return [{ kind: "user", id: context.actor.id }, ...groups.map((id): Subject => ({ kind: "group", id })),
      ...(context.role && context.role !== "guest" ? [{ kind: "members" } as Subject] : [])];
  }

  /** What is needed to decide about some resources: their grants and settings, and those of every folder above them. */
  async function loaded(context: ExecutionContext, type: string, placements: Map<string, Placement>) {
    const ids = [...new Set([...placements.keys(), ...[...placements.values()].flatMap((placement) => placement.parents)])];
    const [grants, settings, subjects, policy] = await Promise.all([
      repository.grants(context.workspace, type, ids), repository.settings(context.workspace, type, ids), subjectsOf(context), options.policy(context.workspace),
    ]);
    const byResource = <T extends { resource: string }>(rows: T[]) => {
      const map = new Map<string, T[]>();
      for (const row of rows) map.set(row.resource, [...map.get(row.resource) ?? [], row]);
      return map;
    };
    return { grants: byResource(grants), settings: byResource(settings), subjects, policy };
  }
  type Loaded = Awaited<ReturnType<typeof loaded>>;

  function roleOf(context: ExecutionContext, id: string, placement: Placement, data: Loaded) {
    const sources: AccessExplanation["sources"] = [];
    if (placement.owner === context.actor.id) sources.push({ via: "owner", on: id, role: "manager" });
    for (const on of [id, ...placement.parents]) {
      for (const grant of data.grants.get(on) ?? []) {
        if (!data.subjects.some((subject) => sameSubject(subject, grant.subject))) continue;
        const via = on !== id ? "folder" : grant.subject.kind === "user" ? "direct" : grant.subject.kind === "group" ? "group" : "members";
        sources.push({ via, on, role: grant.role, subject: grant.subject });
      }
    }
    const role = sources.reduce<Role | undefined>((best, source) => higher(best, source.role), undefined);
    return { role, owner: placement.owner === context.actor.id, sources };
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
    const floor = data.policy.floors[key];
    if (floor && rank(floor) > rank(value)) { value = floor; from = "policy"; where = undefined; }
    return {
      key, value, from, ...(where ? { where } : {}), ...(own ? { own: own.value } : {}), version: own?.version ?? 0,
      choices: definition.choices.map((choice) => {
        const byFolder = rank(choice) < rank(ceiling);
        const byPolicy = Boolean(floor && rank(choice) < rank(floor));
        return { value: choice, available: !byFolder && !byPolicy, ...(byPolicy ? { excludedBy: "policy" as const } : byFolder ? { excludedBy: "folder" as const } : {}) };
      }),
    };
  }

  function decide(context: ExecutionContext, id: string, placement: Placement, data: Loaded) {
    const { role, owner, sources } = roleOf(context, id, placement, data);
    const answers = {} as AccessExplanation["actions"];
    for (const action of actions) {
      if (!role) { answers[action] = { allowed: false, limitedBy: { kind: "role", needs: "viewer" } }; continue; }
      if (action === "delete" && !owner) { answers[action] = { allowed: false, limitedBy: { kind: "role", needs: "manager" } }; continue; }
      const fixed = fixedRole[action];
      if (fixed) { answers[action] = atLeast(role, fixed) ? { allowed: true } : { allowed: false, limitedBy: { kind: "role", needs: fixed } }; continue; }
      const key = settingOf(action)!;
      // Managers do what any setting allows; a setting moves the line among the others.
      const line = settingInEffect(key, id, placement, data);
      if (atLeast(role, line.value) || role === "manager") { answers[action] = { allowed: true }; continue; }
      answers[action] = { allowed: false, limitedBy: { kind: line.from === "policy" ? "policy" : "setting", setting: key, ...(line.where ? { where: line.where } : {}), needs: line.value } };
    }
    return { role, owner, sources, answers };
  }

  const capabilitiesOf = (answers: AccessExplanation["actions"]) =>
    Object.fromEntries(Object.entries(capabilityOf).map(([name, action]) => [name, answers[action].allowed])) as unknown as FileCapabilities;

  async function one(context: ExecutionContext, resource: ResourceRef) {
    if (resource.workspace !== context.workspace) throw unknown();
    const placement = (await resolver(resource.type).resolve(context.workspace, [resource.id])).get(resource.id);
    if (!placement) throw unknown();
    const placements = new Map([[resource.id, placement]]);
    const data = await loaded(context, resource.type, placements);
    return { placement, data, decision: decide(context, resource.id, placement, data) };
  }

  function refusal(action: Action, limited: NonNullable<AccessExplanation["actions"][Action]["limitedBy"]>) {
    const verb = verbs[action] ?? "That";
    if (limited.kind === "role") return new WorkspaceError("forbidden", action === "delete" ? `${verb} is for its owner.` : `${verb} needs ${article(limited.needs ?? "manager")}'s access.`);
    const by = limited.kind === "policy" ? "your organization's policy" : limited.where ? "the folder it is in" : "its settings";
    return new WorkspaceError("forbidden", `${verb} is limited to ${limited.needs}s and above by ${by}.`);
  }

  async function accessList(context: ExecutionContext, resource: ResourceRef, placement: Placement, data: Loaded): Promise<AccessList> {
    const grants = [resource.id, ...placement.parents].flatMap((on) => (data.grants.get(on) ?? []).map((grant: GrantRow) => ({
      resource: { workspace: context.workspace, type: resource.type, id: on }, subject: grant.subject, role: grant.role, grantedBy: grant.grantedBy, grantedAt: grant.grantedAt,
      ...(on !== resource.id ? { inherited: on } : {}),
    })));
    return { owner: placement.owner, grants, settings: accessSettingKeys.map((key) => settingInEffect(key, resource.id, placement, data)) };
  }

  async function reload(context: ExecutionContext, resource: ResourceRef) {
    const { placement, data } = await one(context, resource);
    return accessList(context, resource, placement, data);
  }

  return {
    register(found) {
      if (resolvers.has(found.type)) throw new Error(`Two modules decide access to ${found.type}.`);
      resolvers.set(found.type, found);
    },
    async check(context, resource, action) {
      const { decision } = await one(context, resource);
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
    async grant(context, resource, subject, role) {
      const { placement, data, decision } = await one(context, resource);
      if (!decision.role) throw unknown();
      if (!decision.answers.share.allowed) throw refusal("share", decision.answers.share.limitedBy!);
      if (rank(role) > rank(decision.role)) throw new WorkspaceError("forbidden", `You can give at most the access you have yourself: ${decision.role}.`);
      if (subject.kind === "user" && subject.id === placement.owner) throw new WorkspaceError("conflict", "That is the file's owner, who has every access already.");
      if (subject.kind === "members" && !(await options.policy(context.workspace)).shareWithMembers) throw new WorkspaceError("forbidden", "Your organization does not let files be shared with all of its members.");
      if (subject.kind === "user" && !await options.isMember(context.workspace, subject.id)) throw new WorkspaceError("invalid_input", "That person is not in this organization. Invite them to the organization first.");
      const there = (data.grants.get(resource.id) ?? []).find((grant) => sameSubject(grant.subject, subject));
      // Adding people is sharing; changing someone who is there already is managing.
      if (there && there.role !== role && !decision.answers.manage_access.allowed) throw refusal("manage_access", decision.answers.manage_access.limitedBy!);
      await repository.atomically(async (store) => {
        await store.putGrant(context.workspace, { type: resource.type, resource: resource.id, subject, role, grantedBy: context.actor.id, grantedAt: now() });
        await options.changed?.(context, resource, { subject, role });
      });
      return reload(context, resource);
    },
    async revoke(context, resource, subject) {
      const { decision } = await one(context, resource);
      if (!decision.role) throw unknown();
      const leaving = subject.kind === "user" && subject.id === context.actor.id;
      if (!leaving && !decision.answers.manage_access.allowed) throw refusal("manage_access", decision.answers.manage_access.limitedBy!);
      await repository.atomically(async (store) => {
        await store.removeGrant(context.workspace, resource.type, resource.id, subject);
        await options.changed?.(context, resource, { subject, removed: true });
      });
      // Someone who left may see nothing of it any more.
      return leaving ? { owner: "", grants: [], settings: [] } : reload(context, resource);
    },
    async setSetting(context, resource, key, value, expectedVersion) {
      const { placement, data, decision } = await one(context, resource);
      if (!decision.role) throw unknown();
      if (!decision.answers.manage_access.allowed) throw refusal("manage_access", decision.answers.manage_access.limitedBy!);
      const definition = accessSettings[key];
      if (!definition) throw new WorkspaceError("invalid_input", `${key} is not a setting of a file.`);
      const choice = settingInEffect(key, resource.id, placement, data).choices.find((entry) => entry.value === value);
      if (!choice) throw new WorkspaceError("invalid_input", `${key} is one of ${definition.choices.join(", ")}.`);
      if (!choice.available) throw new WorkspaceError("forbidden", choice.excludedBy === "policy" ? "Your organization's policy does not allow that here." : "The folder this is in does not allow that.");
      const stored = await repository.atomically(async (store) => {
        const done = await store.putSetting(context.workspace, { type: resource.type, resource: resource.id, key, value, changedBy: context.actor.id, changedAt: now() }, expectedVersion);
        if (done) await options.changed?.(context, resource, { setting: key, value });
        return done;
      });
      if (!stored) throw new WorkspaceError("conflict", "Someone changed this setting after you opened it. Reload to see their change.");
      return reload(context, resource);
    },
    async sharedWith(context, type) {
      const subjects = await subjectsOf(context);
      return subjects.length ? repository.granted(context.workspace, type, subjects) : [];
    },
    forget: (workspace, type, ids) => repository.forget(workspace, type, ids),
  };
}

export type { SettingRow };
