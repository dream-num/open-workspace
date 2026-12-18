import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSettings, accessSettingKeys, actions, atLeast, capabilityOf, fixedRole, higher, isModuleSubject, ORGANIZATION_ROLE_SUBJECT, rank, settingOf,
  type AccessExplanation, type AccessSetting, type Action, type FileCapabilities, type Role, type SettingInEffect, type Subject,
} from "@open-workspace/core/access";
import { capabilityActTargets, selectCapabilityActs } from "@open-workspace/core/capability";
import { TARGET_AUDIENCE_SUBJECT } from "@open-workspace/core/groups";
import type { ReviewCatalog, ReviewPublications } from "@open-workspace/server-core/authorization";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  PART_ROLE, partReaches, type Part, type PartAnswer, type PartChanged, type PartDecision, type PartExplanation, type PartGrant, type PartKind, type PartLine,
} from "@open-workspace/core/parts";
import { administers } from "@open-workspace/core/organization";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { AgentLimit, AgentLimits } from "@open-workspace/server-core/agents";
import type { AccessList, Authorization, Placement, Reach, ResourceResolver, SearchTokenResolver, SubjectProvider } from "@open-workspace/server-core/authorization";
import { sameSubject, subjectKey, type AccessRepository, type GrantRow, type SettingRow } from "./repository.ts";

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
 * A person's Workspace Agent (decision 0032) is decided as its person, the actor of its calls, so it never holds what
 * its person does not hold at that moment; then held to its rules (decision 0042): an app it may not use gives it
 * nothing there, an app it may only read in gives it only what reads. Before either, the agent must be its person's,
 * and its person an active member now: otherwise every question about it is refused. It never administers.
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
  departmentsOf?(workspace: string, userId: string): Promise<string[]>;
  /** Whether someone is a member of the organization at all, for a grant that names them. */
  canGrantGroup?(workspace: string, groupId: string): Promise<boolean>;
  isMember(workspace: string, userId: string): Promise<boolean>;
  /** A member's role in the organization, for a decision made for somebody who is not asking. Absent: an ordinary member. */
  roleOf?(workspace: string, userId: string): Promise<ExecutionContext["role"]>;
  /**
   * Whether an id is a service account of the organization (decision 0056), which a grant may name as it names a
   * member: a service account is nobody's member and has only what it is given by name. Absent: there are none.
   */
  isServiceAccount?(workspace: string, id: string): Promise<boolean>;
  policy(workspace: string): Promise<AccessPolicy>;
  /**
   * The agent account with this id in the organization, with the person it acts for and whether it is active, from the
   * accounts module (decision 0032). Absent where there are no accounts: the agents' limits then vouch for the agent.
   */
  agentAccount?(workspace: string, id: string): Promise<{ person: string; active: boolean } | undefined>;
  /** Checks whether granting to a guest user is allowed under the organization's trusted partner domains policy (BP18, ADP-040). */
  checkTrustedDomain?(workspace: string, userId: string): Promise<void>;
  /** Told after a grant or a setting changed, inside its transaction. */
  changed?(context: ExecutionContext, resource: ResourceRef, change: Record<string, unknown>): Promise<void>;
  /** Told after a part was made or changed (decision 0095), inside its transaction. */
  partChanged?(context: ExecutionContext, part: Part, what: PartChanged): Promise<void>;
  now?(): number;
}

const verbs: Partial<Record<Action, string>> = {
  read: "Opening it", comment: "Commenting", edit: "Changing it", create_child: "Adding to it", move: "Moving it", trash: "Putting it in Trash",
  restore: "Bringing it back", delete: "Deleting it for good", list_access: "Seeing who has access", share: "Adding people",
  manage_access: "Changing who has access", copy: "Copying from it", duplicate: "Making a copy", print: "Printing it", download: "Downloading it",
  export: "Exporting it", read_history: "Seeing its versions", restore_version: "Restoring a version", protect: "Protecting a part of it",
};
/** How long the standing of an agent found for one call is kept: the call's own span. */
const VOUCHED_MS = 60_000;
/** What an agent that may only read in an app may still do there: the actions that change nothing. */
const readingActions: ReadonlySet<Action> = new Set(["read", "list_access", "print", "download", "export", "read_history"]);
const levelWords: Record<string, string> = {
  default: "the workspace's default", deployment: "the deployment", file: "the deployment", environment: "the deployment",
  organization: "the organization", group: "a group", person: "its person",
};
/** The refusal of an agent's call by one of its rules, saying which rule and who set it (WSA-065). */
const agentRefusal = (verb: string, limit: AgentLimit) => new WorkspaceError("forbidden",
  `${verb} is not for this agent: ${limit.access === "off" ? "it may not use this app" : "it may only read here"}, by ${limit.rule ?? "its rules"}, set by ${levelWords[limit.level ?? "default"] ?? limit.level}.`,
  { detail: { access: limit.access, ...(limit.rule && limit.level ? { resolution: "forbidden_by_policy", rule: limit.rule, level: limit.level } : {}) } });
const article = (role: Role) => `${/^[aeiou]/.test(role) ? "an" : "a"} ${role}`;
// Keep removals of default grants apart from the grants that confer a role.
const removalSuffix = "/removed-default-grants";
const removedDefaults = (type: string) => type + removalSuffix;
export const isRemovalMarker = (type: string) => type.endsWith(removalSuffix);

function searchSubject(workspace: string, subject: Subject) {
  switch (subject.kind) {
    case "members": return "org:" + workspace;
    case "chat.conversation": return "space:" + subject.id;
    case "organization.department": return "dept:" + subject.id;
    case ORGANIZATION_ROLE_SUBJECT: return "role:" + subject.id;
    default: return subjectKey(subject);
  }
}

/** These handlers check access during execution. Ask for the same file or organization at admission. */
export const initialAgentTargets: import("@open-workspace/server-core/capabilities").AgentResources["targets"] = (definition, type, input, context) => {
  if (type === "organization.organization" && definition.id === "organization.organization.get") {
    const resource = { workspace: context.workspace, type, id: context.workspace };
    return { targets: [resource], uses: [{ resource, action: "read" }] };
  }
  if (type === "drive.folder" && definition.id === "drive.folder.create" && typeof input.folder === "string") {
    const parent = { workspace: context.workspace, type: "drive.file", id: input.folder };
    return { targets: [{ ...parent, type }], uses: [{ resource: parent, action: "create_child" }] };
  }
  if (type !== "drive.file" || definition.administrative || (definition.module !== "drive" && definition.module !== "office")) return;
  if (definition.id === "drive.file.update" && typeof input.id === "string") {
    const file = { workspace: context.workspace, type, id: input.id };
    const uses = [{ resource: file, action: typeof input.name === "string" ? "edit" : "read" }];
    if (typeof input.folder === "string") uses.push({ resource: { ...file, id: input.folder }, action: "create_child" });
    return { targets: [file], uses };
  }
  // Drive and Office check access to existing files. A hidden file must stay hidden even when an app lacks an item.
  const selected = selectCapabilityActs(definition.acts, input);
  const uses = capabilityActTargets(selected, input).flatMap(({ act, resource, id }) =>
    resource === type && id ? [{ resource: { workspace: context.workspace, type, id }, action: act === "edit" ? "edit" : "read" }] : []);
  return { targets: [], uses };
};

/**
 * What the audience service asks beside the port (AX2; audiences.ts): for one person and one type the service resolves,
 * where each of these resources that exists sits, and which of them the person may read now. One resolve and one load for all of them,
 * so that a check of many people costs one such read each. `undefined` for a type nothing here resolves.
 */
export interface AudienceReads {
  /** Whether a module registered how resources of this type are placed, so that this service decides who reads them. */
  resolves(type: string): boolean;
  /** Where each of these resources that exists sits, as the person in `context` finds it: no grant is read. */
  placementsOf(context: ExecutionContext, type: string, ids: readonly string[]): Promise<Map<string, Placement> | undefined>;
  readableAmong(context: ExecutionContext, type: string, ids: readonly string[]): Promise<{ placements: Map<string, Placement>; readable: Set<string> } | undefined>;
}

/** What the access review asks beside the port: the kinds of parts modules registered (decision 0095), to say what a grant on one is inside. */
export interface PartReads { partTypes(): readonly PartKind[] }

interface ReviewProjection { departments: string[]; groups: string[]; audiences: string[] }

export interface ReviewReads {
  reviewTypes(): string[];
  publications: ReviewPublications;
  reviewSession(candidates?: Map<string, string[]>): ReviewDecisions;
}

export type ReviewDecisions = (context: ExecutionContext, type: string, id?: string, projection?: ReviewProjection) => Promise<{
  actions?: readonly Action[];
  parent?: { type: string; placements: Map<string, Placement> };
  origins?: Map<string, string>;
  organizationRead?: boolean;
  names: Map<string, string>;
  placements: Map<string, Placement>;
  decisions: Map<string, AccessExplanation>;
  grants: Map<string, GrantRow[]>;
}>;

export function createAuthorization(options: AuthorizationOptions): Authorization & AudienceReads & PartReads & ReviewReads {
  const { repository } = options;
  const now = options.now ?? Date.now;
  const resolvers = new Map<string, ResourceResolver>();
  const publications: ReviewPublications[] = [];
  const transactionReads = new AsyncLocalStorage<true>();
  const grantChanges = new AsyncLocalStorage<AccessRepository>();
  let invalidateSearch: ((resource: ResourceRef) => Promise<void>) | undefined;
  async function changed(...args: Parameters<NonNullable<AuthorizationOptions["changed"]>>) {
    await invalidateSearch?.(args[1]);
    await options.changed?.(...args);
  }
  function changeGrant(work: (store: AccessRepository) => Promise<void>) {
    const store = grantChanges.getStore();
    return store ? work(store) : repository.atomically(work);
  }
  const readInTransaction = repository.withTransactionReads?.bind(repository);
  const subjectProviders = new Map<string, SubjectProvider>();
  const searchResolvers = new Map<string, SearchTokenResolver>();
  const searchMemberships: ((context: ExecutionContext) => Promise<string[]>)[] = [];
  let agentLimits: AgentLimits | undefined;
  /** The calls whose agent was found to be its actor's and its person a member, by their request, with when. */
  const vouched = new Map<string, number>();
  const unreadable = () => new WorkspaceError("forbidden", "What this agent may do could not be read here, so it may not do it.");

  /**
   * For a call a person's agent makes, the most its rules let it do in resources of this type; nothing for a person's
   * own call. Refuses outright an agent that is not its actor's, whose person is not an active member, or that nothing
   * here can hold to its rules: unknown is a refusal.
   */
  async function agentLine(context: ExecutionContext, type: string): Promise<AgentLimit | undefined> {
    const agent = context.actor.agent;
    if (!agent) return undefined;
    const suspended = () => new WorkspaceError("forbidden", "This agent is suspended: its person is not an active member of the organization.");
    if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "An agent acts only for a person.");
    if (!agentLimits) throw new WorkspaceError("forbidden", "Nothing here decides what a person's agent may do, so it may do nothing.");
    // The agent's standing is read once for each call (its request) and kept for that call alone: a module that decides
    // inside its own transaction cannot read another module's store there. What cannot be read is a refusal.
    const key = `${context.workspace}\n${context.requestId}\n${context.actor.id}\n${agent.id}`;
    if (!vouched.has(key)) {
      const account = options.agentAccount ? await options.agentAccount(context.workspace, agent.id).catch(() => { throw unreadable(); }) : undefined;
      if (options.agentAccount && (!account || account.person !== context.actor.id)) throw new WorkspaceError("forbidden", "This agent does not act for you.");
      if (account && !account.active) throw suspended();
      if (!await options.isMember(context.workspace, context.actor.id).catch(() => { throw unreadable(); })) throw suspended();
      const at = now();
      for (const [entry, since] of vouched) if (since < at - VOUCHED_MS) vouched.delete(entry);
      vouched.set(key, at);
    }
    const limit = await agentLimits.limit(context, type.split(".")[0]).catch(() => { throw unreadable(); });
    if (limit.reason) throw new WorkspaceError("forbidden", limit.reason);
    return limit;
  }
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
    if (context.actor.kind === "service") {
      const subjects: Subject[] = [{ kind: "user", id: context.actor.id }];
      for (const provider of subjectProviders.values()) {
        if (!provider.appointedReader || (kinds && !kinds.has(provider.kind))) continue;
        const id = await provider.appointedReader(context);
        if (!id) continue;
        subjects.push({ kind: provider.kind, id });
        ceilings.set(`${provider.kind}:${id}`, "viewer");
      }
      return { subjects, ceilings };
    }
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
  function resourceFacts(workspace: string, type: string, resources: string[], all: Placement[]) {
    const ids = [...new Set([...resources, ...all.flatMap((placement) => placement.parents)])];
    const defaultIds = [...new Set(all.flatMap(({ boundary }) =>
      boundary?.creatorsManage ? boundary.creators?.map(({ resource }) => resource) ?? [] : []))];
    const byResource = <T extends { resource: string }>(rows: T[]) => {
      const map = new Map<string, T[]>();
      for (const row of rows) {
        const existing = map.get(row.resource);
        if (existing) existing.push(row);
        else map.set(row.resource, [row]);
      }
      return map;
    };
    // Ordinary checks, lists and live deliveries all need the same resource
    // inputs. A transaction must still see its own writes through the joined store.
    const joined = transactionReads.getStore();
    const rules = ids.length > 0 && !joined ? repository.readerRules?.(workspace, type, ids) : undefined;
    const grants = rules ? rules.then(value => value.grants) : repository.grants(workspace, type, ids);
    const removed = () => defaultIds.length ? repository.grants(workspace, removedDefaults(type), defaultIds) : [];
    async function inputs() {
      // Only one query can run at a time on the transaction's client.
      if (joined) {
        const rows = await grants;
        const settings = await repository.settings(workspace, type, ids);
        const policy = await options.policy(workspace);
        return [rows, settings, policy, await removed()] as const;
      }
      const settings = rules ? rules.then(value => value.settings) : repository.settings(workspace, type, ids);
      return Promise.all([grants, settings, options.policy(workspace), removed()]);
    }
    const facts = inputs().then(([rows, settings, policy, removed]) => ({
      grants: byResource(rows),
      settings: byResource(settings), policy, removed: byResource(removed), type,
    }));
    let kinds: Promise<Set<Subject["kind"]>> | undefined;
    const subjectKinds = () => kinds ??= grants.then(rows => new Set(rows.map(row => row.subject.kind)));
    return { facts, subjectKinds, type };
  }

  async function forReader(context: ExecutionContext, lookup: ReturnType<typeof resourceFacts>, matchGrantedSubjects: boolean) {
    const memberships = () => matchGrantedSubjects
      ? lookup.subjectKinds().then(kinds => subjectsWithCeilings(context, kinds))
      : subjectsWithCeilings(context);
    const [facts, { subjects, ceilings }, agent] = transactionReads.getStore()
      ? [await lookup.facts, await memberships(), await agentLine(context, lookup.type)] as const
      : await Promise.all([lookup.facts, memberships(), agentLine(context, lookup.type)]);
    return { ...facts, subjects, subjectKeys: new Set(subjects.map(subjectKey)), ceilings, agent };
  }

  async function loaded(context: ExecutionContext, type: string, placements: Map<string, Placement>, matchGrantedSubjects = false,
    /** Other places of the same resources, read with them: where a move would put one. */
    also: Placement[] = []) {
    const facts = resourceFacts(context.workspace, type, [...placements.keys()], [...placements.values(), ...also]);
    return forReader(context, facts, matchGrantedSubjects);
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

  /**
   * Everyone a resource at a placement gives a role, by subject: its owner outside a container, the container's members,
   * and the grants on it and the folders above it, each subject at the highest role it is given.
   */
  async function audienceAt(id: string, placement: Placement, data: Loaded) {
    const audience = new Map<string, { subject: Subject; role: Role }>();
    const add = (subject: Subject, role: Role) => {
      const key = subject.kind === "members" ? "members" : `${subject.kind}:${subject.id}`;
      if (rank(role) > rank(audience.get(key)?.role)) audience.set(key, { subject, role });
    };
    if (!placement.boundary) add({ kind: "user", id: placement.owner }, "manager");
    for (const member of await placement.boundary?.members?.() ?? []) add(member.subject, member.role);
    for (const on of [id, ...placement.parents]) for (const grant of grantsAt(on, placement, data)) add(grant.subject, grant.role);
    return audience;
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
        if (!data.subjectKeys.has(subjectKey(grant.subject))) continue;
        const via = on !== id ? "folder" : grant.subject.kind === "user" ? "direct" : grant.subject.kind === ORGANIZATION_ROLE_SUBJECT ? "role" : grant.subject.kind === "group" || isModuleSubject(grant.subject) ? "group" : "members";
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

  function decideActions<A extends Action>(requested: readonly A[], context: ExecutionContext, id: string, placement: Placement, data: Loaded, resolved?: ReturnType<typeof roleOf>) {
    const { role, owner, sources } = resolved ?? roleOf(context, id, placement, data);
    const answers = {} as Pick<AccessExplanation["actions"], A>;
    for (const action of requested) {
      if (!role) { answers[action] = { allowed: false, limitedBy: { kind: "role", needs: "viewer" } }; continue; }
      // Policy restrictions (such as BP30 sensitivity label noExternalSharing / noDownload) are hard ceilings evaluated
      // BEFORE any positive container/boundary action override so a shared drive can never defeat a label rule.
      if (placement.restrictions?.denyAll || placement.restrictions?.actions?.[action] === false) {
        answers[action] = { allowed: false, limitedBy: { kind: "policy", where: "label" } };
        continue;
      }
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
    // An agent has its person's answers, cut to what its rules leave it (decision 0042): never more.
    const { agent } = data;
    if (role && agent && agent.access !== "change") {
      for (const action of requested) {
        if (!answers[action].allowed || (agent.access === "read" && readingActions.has(action))) continue;
        answers[action] = { allowed: false, limitedBy: { kind: "agent", ...(agent.rule ? { rule: agent.rule } : {}), ...(agent.level ? { level: agent.level } : {}) } };
      }
    }
    return { role, owner, sources, answers };
  }

  function decide(context: ExecutionContext, id: string, placement: Placement, data: Loaded, resolved?: ReturnType<typeof roleOf>) {
    return decideActions(actions, context, id, placement, data, resolved);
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
      if (put) await changed(context, resource, change);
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

  function refusal(action: Action, limited: NonNullable<AccessExplanation["actions"][Action]["limitedBy"]>, data?: { agent?: AgentLimit }) {
    const verb = verbs[action] ?? "That";
    if (limited.kind === "agent") return agentRefusal(verb, data?.agent ?? { access: "read", ...(limited.rule ? { rule: limited.rule } : {}), ...(limited.level ? { level: limited.level } : {}) });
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
    if (context.actor.agent) throw new WorkspaceError("forbidden", "A person's agent does not administer, whatever its person may do.");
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
    if (placement.restrictions?.permitsGrant && !await placement.restrictions.permitsGrant(subject)) {
      throw placement.restrictions.refusal?.("share") ?? new WorkspaceError("forbidden", "This file's sensitivity label does not allow external sharing.");
    }
    if (subject.kind === "members" && !(await options.policy(context.workspace)).shareWithMembers) throw new WorkspaceError("forbidden", "Your organization does not let files be shared with all of its members.");
    if (subject.kind === "group" && options.canGrantGroup && !await options.canGrantGroup(context.workspace, subject.id)) {
      throw new WorkspaceError("invalid_input", "Choose a group available for sharing.");
    }
    if (subject.kind === "user" && !await options.isMember(context.workspace, subject.id) && !await options.isServiceAccount?.(context.workspace, subject.id)) {
      throw new WorkspaceError("invalid_input", "That person is not in this organization. Invite them to the organization first.");
    }
    if (subject.kind === "user") await options.checkTrustedDomain?.(context.workspace, subject.id);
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


  /* ---- parts of a resource (decision 0095): a narrowing under the parent, decided after it ---- */

  const partKinds = new Map<string, PartKind & { ready?: (workspace: string, parent: string) => Promise<void> }>();
  const partKindOf = (type: string) => {
    const found = partKinds.get(type);
    if (!found) throw new WorkspaceError("unsupported", `Nothing here decides parts of the kind ${type}.`);
    return found;
  };
  const noPart = () => new WorkspaceError("not_found", "There is no such protected part, or it is not in a file shared with you.");
  const partRef = (workspace: string, part: { type: string; id: string }): ResourceRef => ({ workspace, type: part.type, id: part.id });

  /** The parent as the caller finds it, decided as it always is: a part never changes the parent's answer. */
  async function parentOf(context: ExecutionContext, kind: PartKind, parent: string) {
    const found = await one(context, { workspace: context.workspace, type: kind.parent, id: parent });
    if (!found.decision.role || !found.decision.answers.read.allowed) throw noPart();
    return found;
  }

  /** Whether someone else has a role that changes the parent, decided as they would be themselves. */
  async function changesParent(context: ExecutionContext, kind: PartKind, parent: string, user: string) {
    const member = await options.isMember(context.workspace, user);
    if (!member && !await options.isServiceAccount?.(context.workspace, user)) return false;
    const { delegation: _delegation, role: _role, ...rest } = context;
    const role = !member ? undefined : options.roleOf ? await options.roleOf(context.workspace, user) : "member";
    const found = await one({ ...rest, ...(role ? { role } : {}), actor: { id: user, name: user, kind: "person" } }, { workspace: context.workspace, type: kind.parent, id: parent }).catch(() => undefined);
    return atLeast(found?.decision.role, "editor");
  }

  /** Whom a part names among the subjects the parent was decided for: how it names the caller. */
  function namedIn(grants: GrantRow[], data: Loaded) {
    const sources: PartExplanation["sources"] = [];
    for (const grant of grants) {
      if (!data.subjectKeys.has(subjectKey(grant.subject)) || grant.role !== PART_ROLE) continue;
      // A set a module keeps may give a person less than the grant says, as on any resource (CHAT-065).
      const ceiling = isModuleSubject(grant.subject) ? data.ceilings.get(`${grant.subject.kind}:${grant.subject.id}`) : undefined;
      if (ceiling && rank(ceiling) < rank(PART_ROLE)) continue;
      const via = grant.subject.kind === "user" ? "direct" : grant.subject.kind === ORGANIZATION_ROLE_SUBJECT ? "role" : grant.subject.kind === "members" ? "members" : "group";
      sources.push({ via, subject: grant.subject });
    }
    return sources;
  }

  /**
   * One part's answers: the parent's answer first, never widened, then the part's own line. Viewing is the parent's
   * reading. Managing needs changing the parent, and then having made the part or managing the parent's access, which
   * its owner and managers do. Every other action needs changing the parent, and then being its owner, the part's maker,
   * someone named on the part, or a line open to all. A maker whose role changes the parent no longer is nobody here.
   */
  function decidePart(context: ExecutionContext, id: string, part: Part | undefined, grants: GrantRow[], parent: ReturnType<typeof decide>, data: Loaded, asked: readonly string[]): PartDecision & { sources: PartExplanation["sources"] } {
    const { owner } = parent;
    const sources = part ? namedIn(grants, data) : [];
    const named = sources.length > 0;
    const maker = part?.createdBy === context.actor.id && atLeast(parent.role, "editor");
    const lineOf = (action: string) => part?.line.actions?.[action] ?? part?.line.edit ?? "named";
    const answers: Record<string, PartAnswer> = {};
    for (const action of asked) {
      const read = parent.answers.read;
      if (action === "view") { answers[action] = read.allowed ? { allowed: true } : { allowed: false, ...(read.limitedBy ? { limitedBy: read.limitedBy } : {}) }; continue; }
      const edit = parent.answers.edit;
      if (!edit.allowed) { answers[action] = { allowed: false, ...(edit.limitedBy ? { limitedBy: edit.limitedBy } : {}) }; continue; }
      const allowed = action === "manage" ? owner || maker || parent.answers.manage_access.allowed : owner || maker || named || lineOf(action) === "all";
      answers[action] = allowed ? { allowed: true } : { allowed: false, limitedBy: { kind: "part", where: id, needs: action === "manage" ? "manager" : "editor" } };
    }
    const passes = owner || maker || named || (Boolean(part) && part!.line.edit === "all" && Object.values(part!.line.actions ?? {}).every((reach) => reach === "all"));
    return { id, known: Boolean(part), named, owner, maker, passes, answers, sources };
  }

  /** Everything needed to decide some parts of one parent for the caller: the parent's decision, the parts, their grants. */
  async function partsDecided(context: ExecutionContext, type: string, parent: string, ids?: string[]) {
    const kind = partKindOf(type);
    const found = await parentOf(context, kind, parent);
    const rows = ids ? (await repository.parts(context.workspace, type, ids)).filter((part) => part.parent === parent)
      : await repository.partsUnder(context.workspace, type, [parent]);
    const grants = rows.length ? await repository.grants(context.workspace, type, rows.map((part) => part.id)) : [];
    const byPart = new Map<string, GrantRow[]>();
    for (const grant of grants) byPart.set(grant.resource, [...byPart.get(grant.resource) ?? [], grant]);
    const parts = new Map(rows.map((part) => [part.id, part]));
    const decideOne = (id: string, asked: readonly string[]) => decidePart(context, id, parts.get(id), byPart.get(id) ?? [], found.decision, found.data, asked);
    return { kind, ...found, parts, byPart, decideOne };
  }

  /** The part a reference names, with its parent's decision for the caller. */
  async function partAt(context: ExecutionContext, ref: ResourceRef) {
    if (ref.workspace !== context.workspace) throw noPart();
    partKindOf(ref.type);
    const [part] = await repository.parts(context.workspace, ref.type, [ref.id]);
    if (!part) throw noPart();
    const decided = await partsDecided(context, ref.type, part.parent, [ref.id]);
    return { part, ...decided };
  }

  function partRefusal(action: string, part: { id: string; name: string }, answer: PartAnswer, data: Loaded, placement: Placement) {
    const limited = answer.limitedBy;
    if (limited?.kind !== "part") {
      const fileAction: Action = action === "view" ? "read" : "edit";
      if (limited?.kind === "policy" && limited.where === "label" && placement.restrictions?.refusal) return placement.restrictions.refusal(fileAction);
      return (limited?.kind === "drive" ? placement.boundary?.refusal?.() : undefined) ?? refusal(fileAction, limited ?? { kind: "role", needs: "editor" }, data);
    }
    const named = part.name ? `"${part.name}"` : "this part";
    return new WorkspaceError("forbidden", limited.needs === "manager"
      ? `Changing the protection of ${named} is for whoever protected it and for the file's owner and managers.`
      : `${named} is protected: only whoever protected it, the people its protection names and the file's owner change it. Ask for access to it.`,
    { detail: { part: { id: part.id, name: part.name }, needs: limited.needs ?? "editor" } as unknown as Record<string, never> });
  }

  function checkedLine(line: PartLine | undefined): PartLine {
    if (!line || !partReaches.includes(line.edit)) throw new WorkspaceError("invalid_input", `A protected part's line is one of ${partReaches.join(", ")}.`);
    for (const [action, reach] of Object.entries(line.actions ?? {})) {
      if (!partReaches.includes(reach) || action === "view" || action === "manage") throw new WorkspaceError("invalid_input", `The line for ${action} is one of ${partReaches.join(", ")}.`);
    }
    return { edit: line.edit, ...(line.actions && Object.keys(line.actions).length ? { actions: { ...line.actions } } : {}) };
  }
  const listedGrants = (grants: GrantRow[]): PartGrant[] => grants.filter((grant) => grant.role === PART_ROLE)
    .map((grant) => ({ subject: grant.subject, grantedBy: grant.grantedBy, grantedAt: grant.grantedAt }));
  /** The context of the service's own work on a part, outside anyone's request. */
  const systemOf = (workspace: string): ExecutionContext => ({ workspace, actor: { id: "system", name: "Open Workspace", kind: "system" }, scopes: [], channel: "page", requestId: randomUUID() });

  const putNamed = async (store: Parameters<Parameters<typeof changeGrant>[0]>[0], context: ExecutionContext, part: Part, subject: Subject) => {
    await store.putGrant(context.workspace, { type: part.type, resource: part.id, subject, role: PART_ROLE, grantedBy: context.actor.id, grantedAt: now() });
    await options.changed?.(context, partRef(context.workspace, part), { subject, role: PART_ROLE, parent: part.parent });
  };

  const parts: PartReads & Pick<Authorization, "registerParts" | "createPart" | "changePart" | "partsOf" | "decideParts" | "checkPart" | "explainPart" | "partGrants"
    | "grantPart" | "revokePart" | "unpassedParts" | "boundParts" | "adoptParts"> = {
    partTypes: () => [...partKinds.values()],
    registerParts(kind, ready) {
      if (partKinds.has(kind.type)) throw new Error(`Two modules keep parts of the kind ${kind.type}.`);
      if (!isModuleSubject({ kind: kind.type as Subject["kind"], id: "" } as Subject)) throw new Error(`A kind of part is named <module>.<type>, not ${kind.type}.`);
      partKinds.set(kind.type, { type: kind.type, parent: kind.parent, ...(ready ? { ready } : {}) });
    },
    async createPart(context, draft) {
      const kind = partKindOf(draft.type);
      const { placement, data, decision } = await parentOf(context, kind, draft.parent);
      if (!decision.answers.protect.allowed) throw refusal("protect", decision.answers.protect.limitedBy!, data);
      const line = checkedLine(draft.line);
      if (!draft.kind?.trim()) throw new WorkspaceError("invalid_input", "A protected part says what kind of part it is.");
      const isOwner = (subject: Subject) => !placement.boundary && subject.kind === "user" && subject.id === placement.owner;
      const maker: Subject = { kind: "user", id: context.actor.id };
      // The parent's owner passes every line already: naming them would say nothing. Its maker passes what they protected.
      const named = (draft.named ?? []).filter((subject) => !isOwner(subject) && !sameSubject(subject, maker));
      for (const subject of named) await grantable(context, placement, subject);
      if (!decision.owner && context.actor.kind !== "system") named.unshift(maker);
      const at = now();
      // Out of effect until its parent's content binds it: a protection nobody finds in the document keeps nobody out.
      const part: Part = {
        type: kind.type, id: randomUUID(), parent: draft.parent, kind: draft.kind.trim(), name: (draft.name ?? "").trim(), line,
        ...(draft.detail ? { detail: draft.detail } : {}), createdBy: context.actor.id, createdAt: at, changedBy: context.actor.id, changedAt: at, version: 1, removedAt: at,
      };
      await changeGrant(async (store) => {
        if (!await store.putPart(context.workspace, part, 0)) throw new WorkspaceError("conflict", "That part exists already.");
        for (const subject of named) await putNamed(store, context, part, subject);
        await options.partChanged?.(context, part, "created");
      });
      return part;
    },
    async changePart(context, ref, change) {
      const { part, decideOne, data, placement } = await partAt(context, ref);
      const answer = decideOne(part.id, ["manage"]).answers.manage;
      if (!answer.allowed) throw partRefusal("manage", part, answer, data, placement);
      if (change.expectedVersion !== undefined && change.expectedVersion !== part.version) {
        throw new WorkspaceError("conflict", "Someone changed this protection after you read it. Read it again to see their change.");
      }
      const next: Part = {
        ...part, ...(change.name !== undefined ? { name: change.name.trim() } : {}), ...(change.line ? { line: checkedLine(change.line) } : {}),
        ...(change.detail ? { detail: change.detail } : {}), changedBy: context.actor.id, changedAt: now(), version: part.version + 1,
      };
      await repository.atomically(async (store) => {
        if (!await store.putPart(context.workspace, next, part.version)) throw new WorkspaceError("conflict", "Someone changed this protection at the same time. Try again.");
        await options.partChanged?.(context, next, "changed");
      });
      return next;
    },
    async partsOf(context, type, parent, options = {}) {
      const kind = partKindOf(type);
      await parentOf(context, kind, parent);
      const rows = options.ids ? await repository.parts(context.workspace, type, options.ids) : await repository.partsUnder(context.workspace, type, [parent]);
      return rows.filter((part) => part.parent === parent && (options.removed || part.removedAt === undefined));
    },
    async decideParts(context, type, parent, ids, asked) {
      const { decideOne } = await partsDecided(context, type, parent, [...new Set(ids)]);
      return new Map(ids.map((id) => {
        const { sources: _sources, ...decision } = decideOne(id, asked);
        return [id, decision];
      }));
    },
    async checkPart(context, ref, action) {
      const { part, decideOne, data, placement } = await partAt(context, ref);
      const { sources: _sources, ...decision } = decideOne(part.id, [action]);
      const answer = decision.answers[action];
      if (!answer.allowed) throw partRefusal(action, part, answer, data, placement);
      return decision;
    },
    async explainPart(context, ref) {
      const { part, decideOne, kind, decision } = await partAt(context, ref);
      const asked = [...new Set(["view", "edit", "manage", ...Object.keys(part.line.actions ?? {})])];
      const decided = decideOne(part.id, asked);
      return {
        part, named: decided.named, owner: decided.owner, maker: decided.maker, passes: decided.passes, held: await changesParent(context, kind, part.parent, part.createdBy), sources: decided.sources,
        parent: { type: kind.parent, id: part.parent, role: decision.role ?? null }, actions: decided.answers,
      };
    },
    async partGrants(context, ref) {
      const { part, decideOne, decision, byPart } = await partAt(context, ref);
      if (!decision.answers.list_access.allowed && !decideOne(part.id, ["manage"]).answers.manage.allowed) {
        throw new WorkspaceError("forbidden", "Seeing whom a protection names needs seeing who has access to the file, or managing the protection.");
      }
      return listedGrants(byPart.get(part.id) ?? []);
    },
    async grantPart(context, ref, subject) {
      const { part, decideOne, data, placement } = await partAt(context, ref);
      const answer = decideOne(part.id, ["manage"]).answers.manage;
      if (!answer.allowed) throw partRefusal("manage", part, answer, data, placement);
      await grantable(context, placement, subject);
      await changeGrant((store) => putNamed(store, context, part, subject));
      return listedGrants(await repository.grants(context.workspace, part.type, [part.id]));
    },
    async revokePart(context, ref, subject) {
      const { part, decideOne, data, placement } = await partAt(context, ref);
      const leaving = subject.kind === "user" && subject.id === context.actor.id;
      const answer = decideOne(part.id, ["manage"]).answers.manage;
      if (!leaving && !answer.allowed) throw partRefusal("manage", part, answer, data, placement);
      // The part is its maker's while they may change the parent: taking their name off would only hide that.
      if (subject.kind === "user" && subject.id === part.createdBy && await changesParent(context, partKindOf(part.type), part.parent, subject.id)) {
        throw new WorkspaceError("conflict", leaving ? "You protected this part, so it stays yours. Remove the protection instead."
          : "They protected this part, so it is theirs for as long as they may change the file. Remove the protection, or change their access to the file.");
      }
      await changeGrant(async (store) => {
        await store.removeGrant(context.workspace, part.type, part.id, subject);
        await options.changed?.(context, partRef(context.workspace, part), { subject, removed: true, parent: part.parent });
      });
      return listedGrants(await repository.grants(context.workspace, part.type, [part.id]));
    },
    async unpassedParts(context, parent) {
      if (parent.workspace !== context.workspace) throw unknown();
      const kinds = [...partKinds.values()].filter((kind) => kind.parent === parent.type);
      const unpassed: Part[] = [];
      for (const kind of kinds) {
        await kind.ready?.(context.workspace, parent.id);
        const inEffect = (await repository.partsUnder(context.workspace, kind.type, [parent.id])).filter((part) => part.removedAt === undefined);
        if (!inEffect.length) continue;
        const { decideOne, parts: kept } = await partsDecided(context, kind.type, parent.id, inEffect.map((part) => part.id));
        for (const part of inEffect) if (!decideOne(part.id, []).passes) unpassed.push(kept.get(part.id) ?? part);
      }
      return unpassed;
    },
    async boundParts(workspace, type, parent, bound, { adding, by } = {}) {
      partKindOf(type);
      const held = new Set(bound);
      const context = by ?? systemOf(workspace);
      for (const { id } of await repository.partsUnder(workspace, type, [parent])) {
        // Another change of the part may come between the read and the write: the part is then read again.
        for (let attempt = 0; attempt < 5; attempt++) {
          const [part] = await repository.parts(workspace, type, [id]);
          const inEffect = part && part.removedAt === undefined;
          if (!part || held.has(id) === inEffect || (inEffect && adding)) break;
          const { removedAt: _removedAt, ...kept } = part;
          const next: Part = { ...kept, ...(held.has(id) ? {} : { removedAt: now() }), version: part.version + 1 };
          const written = await repository.atomically(async (store) => {
            if (!await store.putPart(workspace, next, part.version)) return false;
            await options.partChanged?.(context, next, held.has(id) ? "bound" : "unbound");
            return true;
          });
          if (written) break;
        }
      }
    },
    async adoptParts(workspace, type, parent, found, { by, names, keep }) {
      partKindOf(type);
      const ids = new Map<string, string>();
      if (!found.length) return ids;
      const known = new Map((await repository.parts(workspace, type, found.map((entry) => entry.id))).map((part) => [part.id, part]));
      const at = now();
      const context = { ...systemOf(workspace), actor: { id: by, name: by, kind: "person" as const } };
      await repository.atomically(async (store) => {
        for (const entry of found) {
          const source = known.get(entry.id);
          if (source?.parent === parent) {
            ids.set(entry.id, entry.id);
            // What the content calls a part made without a name is its name from now on, so that a refusal can say it.
            if (!source.name && entry.name) await store.putPart(workspace, { ...source, name: entry.name, version: source.version + 1 }, source.version);
            continue;
          }
          if (ids.has(entry.id)) continue;
          const part: Part = {
            type, id: keep && !source ? entry.id : randomUUID(), parent, kind: source?.kind ?? entry.kind, name: source?.name ?? entry.name ?? "",
            line: source?.line ?? (entry.line ? checkedLine(entry.line) : { edit: "named" }),
            ...(source?.detail ?? entry.detail ? { detail: source?.detail ?? entry.detail } : {}),
            createdBy: by, createdAt: at, changedBy: by, changedAt: at, version: 1,
          };
          if (!await store.putPart(workspace, part, 0)) throw new WorkspaceError("conflict", "Someone changed this document's protections at the same time. Try again.");
          if (names) await putNamed(store, context, part, { kind: "user", id: names });
          await options.partChanged?.(context, part, "created");
          ids.set(entry.id, part.id);
        }
      });
      return ids;
    },
  };

  function readBatch(resource: ResourceRef, readers: ExecutionContext[]) {
    const found = resolvers.get(resource.type);
    if (!found?.resolveReaders || transactionReads.getStore() || !readers.length) return undefined;
    const { workspace, type, id } = resource;
    const local = readers.filter(context => context.workspace === workspace);
    const resolving = found.resolveReaders(workspace, id, local);
    const direct = found.directReaderRules ? resourceFacts(workspace, type, [id], []) : undefined;
    return Promise.all([resolving, direct?.facts]).then(async ([placements]) => {
      const all = [...new Set(placements.values())];
      // A resolver gaining a parent or a creator default must still see every
      // applicable rule. Never let an optimization narrow the grant lookup.
      const lookup = direct && all.every(item => !item.parents.length && !item.boundary?.creatorsManage)
        ? direct : resourceFacts(workspace, type, [id], all);
      // Without grants or creator defaults, no subject can contribute to roleOf. Avoid constructing
      // promises, maps and subject keys per socket. The placement and decision remain per reader.
      const facts = await lookup.facts;
      const ungranted: Loaded | undefined = facts.grants.size ? undefined : {
        ...facts, subjects: [], subjectKeys: new Set(), ceilings: new Map(), agent: undefined,
      };
      // Synchronous decisions need no per-socket promise chain. A slow agent
      // or subject lookup still settles independently of all the others.
      return readers.map(context => {
        const placement = placements.get(context);
        if (context.workspace !== workspace || !placement || placement.boundary?.hidden) return false;
        const decide = (data: Loaded) => {
          const resolved = data === ungranted && placement.boundary
            ? { role: placement.boundary.role, owner: false, sources: [] }
            : undefined;
          const decision = decideActions(["read"], context, id, placement, data, resolved);
          return Boolean(decision.role && decision.answers.read.allowed);
        };
        if (!ungranted || context.actor.agent || placement.boundary?.creatorsManage) {
          return forReader(context, lookup, true).then(decide);
        }
        try { return decide(ungranted); }
        catch (error) { return Promise.reject<boolean>(error); }
      });
    });
  }

  function projectMemberships(data: Loaded, projection?: ReviewProjection) {
    if (projection) {
      // Replace only the membership sets materialized by the transfer preview. No live grants change.
      const keys = new Set(data.subjects.filter(subject => subject.kind !== "group"
        && subject.kind !== "organization.department" && subject.kind !== TARGET_AUDIENCE_SUBJECT).map(subjectKey));
      for (const group of projection.groups) keys.add(subjectKey({ kind: "group", id: group }));
      for (const dept of projection.departments) keys.add(subjectKey({ kind: "organization.department", id: dept }));
      for (const audience of projection.audiences) keys.add(subjectKey({ kind: TARGET_AUDIENCE_SUBJECT, id: audience }));
      data.subjectKeys = keys;
    }
  }

  // A stored grant is a candidate, never proof of access. Use the same reader-dependent placement as check().
  async function resolveGranted(context: ExecutionContext, found: ResourceResolver, id: string | undefined, granted: string[]): Promise<ReviewCatalog> {
    const names = await found.reviewResources?.(context, id) ?? new Map<string, string>();
    const ids = id ? [id] : [...new Set([...granted, ...names.keys()])];
    const placements = ids.length ? await found.resolve(context.workspace, ids, context) : new Map<string, Placement>();
    return { placements, names };
  }

  async function reviewParts(context: ExecutionContext, kind: PartKind, id: string | undefined, projection: ReviewProjection | undefined, read: ReviewDecisions) {
    const { workspace } = context;
    const selected = id ? await repository.parts(workspace, kind.type, [id]) : undefined;
    if (id && (!selected?.length || selected[0].removedAt !== undefined)) {
      return { placements: new Map<string, Placement>(), names: new Map<string, string>(), decisions: new Map<string, AccessExplanation>(), grants: new Map<string, GrantRow[]>() };
    }
    const parents = await read(context, kind.parent, selected?.[0]?.parent, projection);
    const rows = selected ?? (parents.decisions.size ? await repository.partsUnder(workspace, kind.type, [...parents.decisions.keys()]) : []);
    const placements = new Map<string, Placement>();
    const names = new Map<string, string>();
    const origins = new Map<string, string>();
    const decisions = new Map<string, AccessExplanation>();
    const available = rows.filter(part => part.removedAt === undefined && parents.decisions.has(part.parent));
    const rules = resourceFacts(workspace, kind.type, available.map(part => part.id), []);
    // Parent and part subjects may differ. Apply the same membership projection to both.
    const data = await forReader(context, rules, true);
    projectMemberships(data, projection);
    for (const part of available) {
      const parent = parents.decisions.get(part.parent)!;
      const resolved = decidePart(context, part.id, part, data.grants.get(part.id) ?? [], {
        role: parent.role ?? undefined, owner: parent.owner, sources: parent.sources, answers: parent.actions,
      }, data, ["view", "edit", "manage"]);
      const role = !resolved.answers.edit.allowed ? "viewer" : resolved.answers.manage.allowed ? "manager" : "editor";
      const sources: AccessExplanation["sources"] = [{ via: "drive", on: part.parent, role: parent.role! }];
      if (parent.owner) sources.push({ via: "owner", on: part.id, role });
      for (const source of resolved.sources) sources.push({ ...source, on: part.id, role: PART_ROLE });
      decisions.set(part.id, {
        role, owner: parent.owner, sources,
        actions: { ...parent.actions, read: resolved.answers.view, edit: resolved.answers.edit, manage_access: resolved.answers.manage },
      });
      placements.set(part.id, { owner: parents.placements.get(part.parent)!.owner, parents: [], boundary: { id: part.parent, reviewSource: "parent" } });
      names.set(part.id, part.name);
      origins.set(part.id, parents.names.get(part.parent) ?? part.parent);
    }
    return { placements, names, origins, decisions, parent: { type: kind.parent, placements: parents.placements }, grants: data.grants, actions: ["read", "edit", "manage_access"] as const };
  }

  /** Request-local caches. Only the catalog itself and the raw rules can be shared across readers. */
  function reviewSession(candidates = new Map<string, string[]>()): ReviewDecisions {
    const shared = new Map<string, { catalog: ReviewCatalog; rules: ReturnType<typeof resourceFacts> }>();
    const evaluated = new Map<string, Awaited<ReturnType<ReviewDecisions>>>();
    const read: ReviewDecisions = async (context, type, id, projection) => {
      const key = JSON.stringify([context.workspace, type, id, id ? undefined : context.actor.id]);
      // A person review evaluates a whole catalog once, including any dependent app's source files.
      if (!id && evaluated.has(key)) return evaluated.get(key)!;
      const partKind = partKinds.get(type);
      if (partKind) return reviewParts(context, partKind, id, projection, read);
      const found = resolver(type);
      const cached = shared.get(key);
      const source = async (kind: string, sourceId: string) => {
        const base = await read(context, kind, id ? sourceId : undefined, projection);
        const resolved = base.decisions.get(sourceId);
        return { name: base.names.get(sourceId), owner: base.placements.get(sourceId)?.owner, role: resolved?.role ?? undefined, capabilities: resolved && capabilitiesOf(resolved.actions) };
      };
      const readable = async (kind: string) => [...(await read(context, kind, undefined, projection)).decisions.keys()];
      const catalog = cached?.catalog ?? (found.reviewCatalog
        ? await found.reviewCatalog(context, id, projection?.departments, source, readable, projection?.groups)
        : await resolveGranted(context, found, id, candidates.get(type) ?? []));
      const { placements, names, origins } = catalog;
      const supported = found.reviewActions ?? ["read"] as const;
      if (!placements.size) return { names, placements, decisions: new Map(), grants: new Map(), actions: supported };
      const rules = cached?.rules ?? resourceFacts(context.workspace, type, [...placements.keys()], [...placements.values()]);
      if (id && !cached && catalog.readerIndependent) shared.set(key, { catalog, rules });
      const data = await forReader(context, rules, true);
      projectMemberships(data, projection);
      const decisions = new Map<string, AccessExplanation>();
      for (const [key, placement] of placements) {
        const resolved = roleOf(context, key, placement, data);
        if (!resolved.role) continue;
        const decision = decide(context, key, placement, data, resolved);
        if (!decision.answers.read.allowed) continue;
        const owner = decision.owner || Boolean((catalog.organizationRead || placement.boundary?.reviewSource === "owner") && placement.owner === context.actor.id);
        const explanation = { role: resolved.role, owner, sources: decision.sources, actions: decision.answers };
        const reviewed = found.reviewDecision ? await found.reviewDecision(context, key, explanation) : explanation;
        if (reviewed?.actions.read.allowed) decisions.set(key, reviewed);
      }
      const result = { names, placements, origins, actions: supported, organizationRead: catalog.organizationRead, decisions, grants: data.grants };
      if (!id) evaluated.set(key, result);
      return result;
    };
    return read;
  }

  async function grantCandidates(context: ExecutionContext, type: string) {
    if ((await agentLine(context, type))?.access === "off") return [];
    // A personal calendar or list can have no sharing at all. Only ask providers named by live grants.
    let kinds: Set<Subject["kind"]> | undefined;
    if (context.actor.kind === "person" && !transactionReads.getStore()) {
      kinds = new Set(await repository.grantedKinds(context.workspace, type, [
        "user", "members", "group", ...[...subjectProviders.values()].map(provider => provider.kind),
      ]));
      if (!kinds.size) return [];
    }
    const { subjects } = await subjectsWithCeilings(context, kinds);
    if (!subjects.length) return [];
    return repository.granted(context.workspace, type, subjects);
  }

  return {
    withTransactionReads: readInTransaction && ((work) => readInTransaction(() => transactionReads.run(true, work))),
    withGrantChanges: readInTransaction && (work => repository.atomically(store =>
      readInTransaction(() => transactionReads.run(true, () => grantChanges.run(store, work))))),
    async grantCovers(context, item, workspace, act, target) {
      if (context.workspace !== workspace || target.workspace !== workspace || !item.acts.includes(act)) return false;
      if (item.revokedAt !== undefined || (item.expiresAt !== undefined && item.expiresAt <= now())) return false;
      if (item.resource.kind !== target.type) return false;
      const root = item.resource.id;
      const resolver = resolvers.get(target.type);
      if (!resolver) return false;
      const placements = await resolver.resolve(workspace, [target.id], context);
      const placement = placements.get(target.id);
      if (!placement || (root !== undefined && target.id !== root && !placement.parents.includes(root))) return false;
      const data = await loaded(context, target.type, placements, !transactionReads.getStore());
      return decide(context, target.id, placement, data).answers.read.allowed;
    },
    registerPublications(read) { publications.push(read); },
    async publications(workspace) {
      const rows = [];
      for (const read of publications) rows.push(...await read(workspace));
      return rows;
    },
    reviewTypes: () => [...resolvers.keys(), ...partKinds.keys()],
    reviewSession,
    register(found) {
      if (resolvers.has(found.type)) throw new Error(`Two modules decide access to ${found.type}.`);
      resolvers.set(found.type, found);
    },
    registerSearchInvalidation(invalidate) { invalidateSearch = invalidate; },
    registerSearchTokens(type, project) {
      if (searchResolvers.has(type)) throw new Error(`Two modules project search access to ${type}.`);
      searchResolvers.set(type, project);
    },
    registerSearchMemberships(provider) { searchMemberships.push(provider); },
    async indexTokensFor(resource) {
      const { workspace, type, id } = resource;
      const project = searchResolvers.get(type);
      let projection = await project?.(resource);
      if (!project) {
        const context: ExecutionContext = { workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: "search-index" };
        const placed = (await resolvers.get(type)?.resolve(workspace, [id], context))?.get(id);
        if (placed?.owner && !placed.boundary?.role) {
          projection = { allow: ["user:" + placed.owner], labels: [], parents: placed.parents };
        }
      }
      // Unknown or caller-dependent placement must not silently exclude a readable document.
      if (!projection) return { allow: ["public:any"], labels: [], dynamic: true };
      const allow = new Set(projection.allow);
      // A source-local id, such as a contact uid, can identify another person's record in a different book.
      if (!resource.source) {
        const grants = await repository.grants(workspace, type, [id, ...projection.parents ?? []]);
        for (const grant of grants) allow.add(searchSubject(workspace, grant.subject));
      }
      return { allow: [...allow], labels: projection.labels, ...(projection.dynamic && { dynamic: true }) };
    },
    async callerTokensFor(context) {
      const blocked = context.delegation?.rules?.blockedSensitivityLabels ?? [];
      const blockedLabels = blocked.map(label => label.trim().toLowerCase()).filter(Boolean).map(label => "label:" + label);
      if (context.actor.kind === "system") return { allow: [], blockedLabels };
      const allow = new Set(["public:any"]);
      for (const subject of await subjectsOf(context)) {
        if (context.role === "guest" && subject.kind !== "user" && subject.kind !== "group" && subject.kind !== "chat.conversation") continue;
        allow.add(searchSubject(context.workspace, subject));
      }
      if (context.actor.kind !== "service" && context.role && context.role !== "guest") {
        for (const id of await options.departmentsOf?.(context.workspace, context.actor.id) ?? []) allow.add("dept:" + id);
      }
      for (const provider of searchMemberships) for (const token of await provider(context)) allow.add(token);
      return { allow: [...allow], blockedLabels };
    },
    registerAgentLimits(limits) {
      if (agentLimits) throw new Error("Two modules hold people's agents to their rules.");
      agentLimits = limits;
    },
    registerSubjects(provider) {
      if (!isModuleSubject({ kind: provider.kind, id: "" })) throw new Error(`A module's subjects are named <module>.<type>, not ${provider.kind}.`);
      if (subjectProviders.has(provider.kind)) throw new Error(`Two modules provide the subjects ${provider.kind}.`);
      subjectProviders.set(provider.kind, provider);
    },
    resolves: (type) => resolvers.has(type),
    async placementsOf(context, type, ids) {
      const found = resolvers.get(type);
      return found && found.resolve(context.workspace, [...new Set(ids)], context);
    },
    async readableAmong(context, type, ids) {
      const found = resolvers.get(type);
      if (!found) return undefined;
      const placements = await found.resolve(context.workspace, [...new Set(ids)], context);
      const data = await loaded(context, type, placements, !transactionReads.getStore());
      const readable = new Set<string>();
      for (const [id, placement] of placements) if (decide(context, id, placement, data).answers.read.allowed) readable.add(id);
      return { placements, readable };
    },
    readBatch,
    readChecks(resource, readers) {
      const batch = readBatch(resource, readers);
      if (batch) return readers.map((_, index) => batch.then(results => results[index]));
    },
    async check(context, resource, action) {
      const { decision, data, placement } = await one(context, resource, action === "read" && !transactionReads.getStore());
      if (!decision.role) throw unknown();
      const answer = decision.answers[action];
      if (!answer.allowed) {
        if (answer.limitedBy?.kind === "policy" && answer.limitedBy.where === "label" && placement.restrictions?.refusal) {
          throw placement.restrictions.refusal(action);
        }
        throw (answer.limitedBy?.kind === "drive" ? placement.boundary?.refusal?.() : undefined) ?? refusal(action, answer.limitedBy!, data);
      }
      return { role: decision.role, owner: decision.owner, capabilities: capabilitiesOf(decision.answers) };
    },
    async reach(context, type, placements, options) {
      const data = await loaded(context, type, placements, !transactionReads.getStore());
      const reached = new Map<string, Reach>();
      // An app the agent may not use shows it nothing.
      if (data.agent?.access === "off") return reached;
      for (const [id, placement] of placements) {
        const resolved = roleOf(context, id, placement, data);
        if (!resolved.role) continue;
        const decision = decide(context, id, placement, data, resolved);
        if (placement.restrictions?.denyAll && !decision.answers.read.allowed) continue;
        const reach: Reach = { role: resolved.role, owner: decision.owner, capabilities: capabilitiesOf(decision.answers) };
        if (options?.listDirectSubjects && decision.answers.list_access.allowed) {
          reach.directSubjects = (data.grants.get(id) ?? []).map(grant => grant.subject);
        }
        reached.set(id, reach);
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
      if (!decision.answers.list_access.allowed) throw refusal("list_access", decision.answers.list_access.limitedBy!, data);
      return accessList(context, resource, placement, data);
    },
    async privateTo(user, resource, placement) {
      if (placement.boundary || placement.owner !== user) return false;
      // A group or organization may gain another member at any time. Its grant always broadens the audience.
      const grants = await repository.grants(resource.workspace, resource.type, [resource.id, ...placement.parents]);
      return grants.every(({ subject }) => subject.kind === "user" && subject.id === user);
    },
    async gains(context, resource, before, after) {
      if (resource.workspace !== context.workspace) throw unknown();
      const data = await loaded(context, resource.type, new Map([[resource.id, before]]), false, [after]);
      // Who has access is told only to whoever may list it, where the resource is and where it would be.
      for (const placement of [before, after]) {
        const { role, answers } = decide(context, resource.id, placement, data);
        if (!role) throw unknown();
        if (!answers.list_access.allowed) throw refusal("list_access", answers.list_access.limitedBy!, data);
      }
      const [had, has] = [await audienceAt(resource.id, before, data), await audienceAt(resource.id, after, data)];
      // The caller's own person is not shared with by their own move.
      return [...has].filter(([key, { role }]) => key !== `user:${context.actor.id}` && rank(role) > rank(had.get(key)?.role))
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, { subject, role }]) => ({ subject, role, ...(had.has(key) ? { had: had.get(key)!.role } : {}) }));
    },
    async publicationAudience(context, audiences) {
      const keys = new Set<string>();
      const visible = new Map<string, Subject>();
      let inherited = false;
      for (const resource of audiences) {
        const { placement, data, decision } = await one(context, resource);
        const canList = Boolean(decision.role && decision.answers.list_access.allowed);
        if (!canList) inherited = true;
        for (const { subject } of (await audienceAt(resource.id, placement, data)).values()) {
          const key = JSON.stringify(subject.kind === "members" ? ["members"] : [subject.kind, subject.id]);
          keys.add(key);
          if (canList) visible.set(key, subject);
        }
        if (placement.boundary?.members || placement.boundary?.permitsGrant) {
          keys.add(JSON.stringify(["boundary", resource.type, placement.boundary.id]));
          if (!placement.boundary.members) inherited = true;
        }
      }
      return { revision: createHash("sha256").update(JSON.stringify([...keys].sort())).digest("hex"),
        subjects: [...visible.keys()].sort().map(key => visible.get(key)!), inherited };
    },
    async checkPublication(context, source, audiences) {
      const from = await one(context, source);
      if (!from.decision.role) throw unknown();
      for (const action of ["read", "export", "share"] as const) {
        if (!from.decision.answers[action].allowed) throw refusal(action, from.decision.answers[action].limitedBy!, from.data);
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
    async directAssignments(workspace, type, userId) {
      const grants = await repository.grantsOf(workspace, { kind: "user", id: userId });
      return grants.filter(grant => grant.type === type).map(grant => grant.resource);
    },
    async withdrawAssignments(context, type, userId, resourceId) {
      // Join the membership change so a rapid reactivation cannot restore a withdrawn role.
      const subject = { kind: "user", id: userId } as const;
      for (const grant of await repository.grantsOf(context.workspace, subject)) {
        if (grant.type !== type || resourceId !== undefined && grant.resource !== resourceId) continue;
        await repository.removeGrant(context.workspace, type, grant.resource, subject);
        await changed(context, { workspace: context.workspace, type, id: grant.resource }, { subject, removed: true });
      }
    },
    async grant(context, resource, subject, role) {
      const { placement, data, decision } = await one(context, resource);
      if (!decision.role) throw unknown();
      if (!decision.answers.share.allowed) throw refusal("share", decision.answers.share.limitedBy!, data);
      if (rank(role) > rank(decision.role)) throw new WorkspaceError("forbidden", `You can give at most the access you have yourself: ${decision.role}.`);
      await grantable(context, placement, subject);
      const there = grantsAt(resource.id, placement, data).find((grant) => sameSubject(grant.subject, subject));
      // Adding people is sharing; changing someone who is there already is managing.
      if (there && there.role !== role && !decision.answers.manage_access.allowed) throw refusal("manage_access", decision.answers.manage_access.limitedBy!, data);
      await changeGrant(async (store) => {
        await store.putGrant(context.workspace, { type: resource.type, resource: resource.id, subject, role, grantedBy: context.actor.id, grantedAt: now() });
        await changed(context, resource, { subject, role });
      });
      return reload(context, resource);
    },
    async revoke(context, resource, subject) {
      const { placement, decision, data } = await one(context, resource);
      if (!decision.role) throw unknown();
      if (data.agent && data.agent.access !== "change") throw agentRefusal(verbs.manage_access ?? "That", data.agent);
      const leaving = subject.kind === "user" && subject.id === context.actor.id;
      if (!leaving && !decision.answers.manage_access.allowed) throw refusal("manage_access", decision.answers.manage_access.limitedBy!, data);
      await changeGrant(async (store) => {
        await removeGrant(store, context, resource, subject, placement);
        await changed(context, resource, { subject, removed: true });
      });
      // Someone who left may see nothing of it any more.
      return leaving ? { owner: "", grants: [], settings: [] } : reload(context, resource);
    },
    async setSetting(context, resource, key, value, expectedVersion) {
      const { placement, data, decision } = await one(context, resource);
      if (!decision.role) throw unknown();
      if (!decision.answers.manage_access.allowed) throw refusal("manage_access", decision.answers.manage_access.limitedBy!, data);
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
      await changeGrant(async (store) => {
        await store.putGrant(context.workspace, { type: resource.type, resource: resource.id, subject, role, grantedBy: context.actor.id, grantedAt: now() });
        await changed(context, resource, { subject, role, byAdministrator: true });
      });
      return (await administered(context, resource)).list();
    },
    async administerRevoke(context, resource, subject, reason) {
      const { placement } = await administered(context, resource);
      await repository.atomically(async (store) => {
        const current = reason === "ownership-transfer" && readInTransaction
          ? (await readInTransaction(() => resolver(resource.type).resolve(context.workspace, [resource.id], context))).get(resource.id)
          : placement;
        if (!current || (reason === "ownership-transfer" && (subject.kind !== "user" || subject.id !== current.owner))) return;
        await removeGrant(store, context, resource, subject, current);
        const change = reason === "ownership-transfer" ? { owner: current.owner } : { removed: true };
        await changed(context, resource, { subject, ...change, byAdministrator: true });
      });
      return (await administered(context, resource)).list();
    },
    async grantedTo(context, subject) {
      if (context.actor.agent || !administers(context.role)) throw new WorkspaceError("forbidden", "Only the organization's owners and administrators see what a subject was given.");
      // The removals of default grants are kept under a type of their own and give nothing.
      return (await repository.grantsOf(context.workspace, subject)).filter((grant) => !grant.type.includes("/"))
        .map((grant) => ({ type: grant.type, id: grant.resource, role: grant.role }));
    },
    grantCandidates,
    async sharedWith(context, type) {
      const ids = await grantCandidates(context, type);
      if (!ids.length) return [];
      const placements = await resolver(type).resolve(context.workspace, ids, context);
      return ids.filter((id) => placements.has(id) && !placements.get(id)!.boundary?.hidden);
    },
    forget: (workspace, type, ids) => repository.atomically(async (store) => {
      await store.forget(workspace, type, ids);
      await store.forget(workspace, removedDefaults(type), ids);
      // A resource that is gone takes its parts and the grants on them with it (decision 0095).
      for (const kind of partKinds.values()) {
        if (kind.parent !== type) continue;
        const inside = (await store.partsUnder(workspace, kind.type, ids)).map((part) => part.id);
        if (!inside.length) continue;
        await store.forget(workspace, kind.type, inside);
        await store.forgetParts(workspace, kind.type, inside);
      }
    }),
    ...parts,
  };
}

export type { SettingRow };
