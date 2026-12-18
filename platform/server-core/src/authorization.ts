import type { AccessExplanation, AccessSetting, Action, FileCapabilities, Grant, ModuleSubjectKind, Role, SettingInEffect, Subject } from "@open-workspace/core/access";
import type { GrantItem } from "@open-workspace/core/grant";
import type { Part, PartChange, PartDecision, PartDraft, PartExplanation, PartGrant, PartKind } from "@open-workspace/core/parts";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceError } from "@open-workspace/core/errors";
import type { ContentUse, ProtectedPlace } from "@open-workspace/core/protection";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { AgentLimits } from "./agents.ts";
import { token } from "./module.ts";

/*
 * The one place that answers whether someone may do something to a resource (W5; architecture.md, section 8). The
 * authorization module answers it; a module that has resources registers how to find each one's owner and the
 * folders above it, and asks before it acts. Every way in asks: the page's routes, the capabilities, the document
 * tools, the tasks (AUTH-07). A refusal for want of any role says nothing of whether the resource exists.
 */

/** A role or ceiling inherited from a container with its own membership. */
export interface AccessBoundary {
  id: string;
  role?: Role;
  /** A read that reveals availability while withholding the resource's details. */
  readScope?: "availability";
  /** Why the container supplied this role. It never grants access on its own. */
  reviewSource?: "owner" | "membership" | "participant" | "assignment" | "approver" | "respondent" | "organization" | "parent";
  /** The caller is outside the container's policy, even if an old file grant still exists. */
  hidden?: boolean;
  actions?: Partial<Record<Action, boolean>>;
  floors?: Partial<Record<AccessSetting, Role>>;
  /** Manager grants supplied at creation until a manager replaces or removes them. */
  creators?: { resource: string; user: string; createdAt: number }[];
  creatorsManage?: boolean;
  permitsGrant?(subject: Subject): Promise<boolean>;
  /** What the container says when it refuses an action itself, where "restricted by its project" would mislead. */
  refusal?(): WorkspaceError;
  /**
   * Whom the container gives a role by membership rather than by grants, as a shared drive gives its members. Asked
   * only to say who would gain by a move (`Authorization.gains`), never to decide a check.
   */
  members?(): Promise<{ subject: Subject; role: Role }[]>;
}

/** Someone who would hold a role on a resource, or a higher one than now, once it is placed elsewhere. */
export interface AudienceGain {
  subject: Subject;
  role: Role;
  /** The role they hold now, when they hold one. */
  had?: Role;
}

/** Policy restrictions attached to a resource (e.g., from BP30 sensitivity labels), independent of ownership. */
export interface PlacementRestrictions {
  /** Denies every action to this caller (e.g., an existing guest accessing a file after a noExternalSharing label is applied). */
  denyAll?: boolean;
  /** Refuses granting access to disallowed subjects (such as guests, groups containing guests, or external users). */
  permitsGrant?(subject: Subject): Promise<boolean>;
  /** Hard action overrides evaluated before any container positive override (such as `{ download: false, export: false, print: false }`). */
  actions?: Partial<Record<Action, boolean>>;
  /** Custom refusal error explaining which label or policy blocked the action or grant. */
  refusal?(action?: Action): WorkspaceError;
}

/** Where a resource sits: who owns it and the folders above it, nearest first. */
export interface Placement { owner: string; parents: string[]; boundary?: AccessBoundary; restrictions?: PlacementRestrictions }

/**
 * A set of people a module keeps, as a subject of grants (decision 0026): a grant to a Chat conversation reaches its
 * members, and stops reaching whoever leaves it. The module answers who is in which; the authorization service asks
 * when it decides, so a grant follows the membership as it is now.
 */
export interface SubjectProvider {
  /** The subjects' kind, `<module>.<type>`, such as `chat.conversation`. */
  kind: ModuleSubjectKind;
  /**
   * The subjects of this kind a person is in, each with the highest role a grant to it may give them where that is
   * limited, as a guest's is by the organization's guest policy.
   */
  of(workspace: string, user: string, context: ExecutionContext): Promise<{ id: string; ceiling?: Role }[]>;
  /** A read-only subject for an internal service with a live appointment. Ordinary service accounts have none. */
  appointedReader?(context: ExecutionContext): Promise<string | undefined>;
  /** Whether a subject exists, for a grant that names it. */
  exists(workspace: string, id: string): Promise<boolean>;
}

export interface ReviewCatalog {
  /** Safe to reuse only when neither the placement nor its restrictions depend on the reader. */
  readerIndependent?: boolean;
  /** This resolver uses a boundary to represent organization-wide reading while retaining individual ownership. */
  organizationRead?: boolean;
  /** Names of source resources when an app derives its access from another catalog. */
  origins?: Map<string, string>;
  placements: Map<string, Placement>;
  names: Map<string, string>;
}

/** Only internal, stable ids and display names. Never pass link credentials to an auditor. */
export type ReviewPublications = (workspace: string) => Promise<import("@open-workspace/core/access-review").ReviewPublication[]>;

export interface ResourceResolver {
  /** Additional candidates such as owned lists and assigned requests. The normal resolver must still allow each one. */
  reviewResources?(context: ExecutionContext, id?: string): Promise<Map<string, string>>;
  /** The operations this application exposes on this kind of resource, using its normal authorization answers. */
  reviewActions?: readonly Action[];
  /** Narrow the engine's answers when the operation also checks a source or a stricter role. */
  reviewDecision?(context: ExecutionContext, id: string, decision: AccessExplanation): Promise<AccessExplanation | undefined>;
  /** The same placements used for ordinary checks. Pass an id for a single resource with its ancestor names. */
  reviewCatalog?(context: ExecutionContext, id: string | undefined, departments: string[] | undefined,
    source: (type: string, id: string) => Promise<{ name?: string; owner?: string; role?: Role; capabilities?: FileCapabilities }>,
    readable: (type: string) => Promise<string[]>, groups?: string[]): Promise<ReviewCatalog>;
  /** `<module>.<type>`, such as `drive.file`. */
  type: string;
  /** The placement of each of these resources of the organization that exists. */
  resolve(workspace: string, ids: string[], context: ExecutionContext): Promise<Map<string, Placement>>;
  /** The same resource for several readers in one event. An absent placement denies access. */
  resolveReaders?(workspace: string, id: string, readers: ExecutionContext[]): Promise<Map<ExecutionContext, Placement>>;
  /** Direct grant and policy inputs can be read alongside placement for a resource without ancestors or creator defaults. */
  directReaderRules?: true;
}

/** One resource as a caller may reach it: their role and what they may do. */
export interface Reach {
  role: Role;
  owner: boolean;
  capabilities: FileCapabilities;
  /** Present only when requested and list_access was allowed on this specific resource. */
  directSubjects?: Subject[];
}

/** Who has access to a resource, and its settings, as the Share dialog shows them. */
export interface AccessList {
  owner: string;
  grants: (Grant & { inherited?: string })[];
  settings: SettingInEffect[];
}

/** Candidate filters only. A match never authorizes disclosure of a passage or its existence. */
export interface SearchAclProjection {
  readonly allow: readonly string[];
  readonly labels: readonly string[];
  /** The module can only describe a superset of the readers. */
  readonly dynamic?: boolean;
}

export interface CallerSearchTokens {
  readonly allow: readonly string[];
  readonly blockedLabels: readonly string[];
}

export type SearchTokenResolver = (resource: ResourceRef) => Promise<(SearchAclProjection & { parents?: string[] }) | undefined>;

export interface Authorization {
  /** Resource-specific audiences, supplemented with grants on the resource and its parents. */
  registerSearchTokens?(type: string, project: SearchTokenResolver): void;
  /** Containers whose membership is decided by their module, including explicitly enrolled service accounts. */
  registerSearchMemberships?(provider: (context: ExecutionContext) => Promise<string[]>): void;
  /** Advance a derived index's access clock in the transaction that changes a resource grant. */
  registerSearchInvalidation?(invalidate: (resource: ResourceRef) => Promise<void>): void;
  indexTokensFor?(resource: ResourceRef): Promise<SearchAclProjection>;
  callerTokensFor?(context: ExecutionContext): Promise<CallerSearchTokens>;
  /** The caller supplies the parent grant's organization. Test the item's act, lifetime and current resource placement. */
  grantCovers?(context: ExecutionContext, grant: GrantItem, workspace: string, act: string, target: ResourceRef): Promise<boolean>;
  register(resolver: ResourceResolver): void;
  registerPublications?(read: ReviewPublications): void;
  /** Checks may join an existing workspace transaction through this scope when the provider supports it. */
  withTransactionReads?<T>(work: () => Promise<T>): Promise<T>;
  /** Check the sources and apply a related set of grant and revoke operations in one access transaction. */
  withGrantChanges?<T>(work: () => Promise<T>): Promise<T>;
  /**
   * Lets the module that keeps people's Workspace Agents narrow them (decision 0032): a context whose actor names an
   * agent is decided as its person, then held to what this says the agent may do in the resource's module. Without
   * it, a context that names an agent is refused. Optional, for implementations made before it.
   */
  registerAgentLimits?(limits: AgentLimits): void;
  /** Lets grants name the sets of people a module keeps. Optional, for implementations made before it. */
  registerSubjects?(provider: SubjectProvider): void;
  /** Refuses unless the context may do the action: `not_found` without any role, `forbidden` below the line, with what drew it. */
  check(context: ExecutionContext, resource: ResourceRef, action: Action): Promise<Reach>;
  /** Independent read decisions in input order. Undefined asks the caller to use check for each reader. */
  readBatch?(resource: ResourceRef, readers: ExecutionContext[]): Promise<(boolean | Promise<boolean>)[]> | undefined;
  readChecks?(resource: ResourceRef, readers: ExecutionContext[]): Promise<boolean>[] | undefined;
  /**
   * The reach of many resources of one type at once, for a list (AUTH-09): only those the caller has a role on are
   * in the answer. `placements` is what the caller resolved already, to spare a second read.
   */
  reach(context: ExecutionContext, type: string, placements: Map<string, Placement>, options?: { listDirectSubjects: boolean }): Promise<Map<string, Reach>>;
  explain(context: ExecutionContext, resource: ResourceRef): Promise<AccessExplanation>;
  /** Who has access and the settings in effect. Needs `list_access`; the caller's own part is in `explain`. */
  access(context: ExecutionContext, resource: ResourceRef): Promise<AccessList>;
  /** Checks for any additional audience on the resource or its ancestors in a resolved personal placement. */
  privateTo?(user: string, resource: ResourceRef, placement: Placement): Promise<boolean>;
  /**
   * Who would gain a role on a resource, or a higher one, were it placed at `after` instead of at `before`, where it is:
   * moving a file into a folder shared with others is sharing it (AGP-024, issue #481). Counted by subject, from the
   * owner, the container's members and the grants on the resource and the folders above it, sorted, with the caller's
   * own person left out. Refuses as `access` does unless the caller may list who has access at both places, so that it
   * tells nobody what they could not list. Joins a transaction under `withTransactionReads` like any check. Optional,
   * for implementations made before it.
   */
  gains?(context: ExecutionContext, resource: ResourceRef, before: Placement, after: Placement): Promise<AudienceGain[]>;
  /** Checks that a source may be exported and shared with the audiences of these resources, without changing any grants. */
  checkPublication?(context: ExecutionContext, source: ResourceRef, audiences: ResourceRef[]): Promise<void>;
  /** An opaque revision of the audience and the subjects whose access lists the caller is allowed to see. */
  publicationAudience?(context: ExecutionContext, audiences: ResourceRef[]): Promise<{ revision: string; subjects: Subject[]; inherited: boolean }>;
  /** For membership lifecycle providers only. Includes direct assignments, never inherited access. */
  directAssignments?(workspace: string, type: string, userId: string): Promise<string[]>;
  withdrawAssignments?(context: ExecutionContext, type: string, userId: string, resourceId?: string): Promise<void>;
  /** Gives a subject a role: `share`, and no higher than the giver's own. A subject that has a role there already gets this one. */
  grant(context: ExecutionContext, resource: ResourceRef, subject: Subject, role: Role): Promise<AccessList>;
  /** Removes a subject's direct role: `manage_access`, or one's own. */
  revoke(context: ExecutionContext, resource: ResourceRef, subject: Subject): Promise<AccessList>;
  /** Changes a setting of the resource: `manage_access`, within the folders' ceilings and the organization's policy. */
  setSetting(context: ExecutionContext, resource: ResourceRef, key: AccessSetting, value: Role, expectedVersion: number): Promise<AccessList>;
  /**
   * For the organization's owners and administrators, from Admin (W13, ADM-03): who has access to any resource of
   * theirs and its settings in effect, without a role on it. Managing is not reading: none of these opens it.
   */
  administer(context: ExecutionContext, resource: ResourceRef): Promise<AccessList>;
  /**
   * An administrator's value for a setting, within the folders' ceilings and the organization's policy, and a lock
   * the resource's managers cannot lift: a reason locks it, `null` lifts the lock, `undefined` leaves it as it is.
   */
  administerSetting(context: ExecutionContext, resource: ResourceRef, key: AccessSetting, value: Role, expectedVersion: number, lock?: string | null): Promise<AccessList>;
  /** An administrator gives a subject a role, as a manager would, with no role on the resource themselves: to add a manager, say. */
  administerGrant(context: ExecutionContext, resource: ResourceRef, subject: Subject, role: Role): Promise<AccessList>;
  /** An administrator removes a subject's direct role, as a manager would. */
  /** Drive clears a new owner's redundant named grant after a handover without revoking access in a restored backup. */
  administerRevoke(context: ExecutionContext, resource: ResourceRef, subject: Subject, reason?: "ownership-transfer"): Promise<AccessList>;
  /**
   * What a subject was given a role on by name, across every type of resource, for the organization's owners and
   * administrators: what a service account reaches, as Admin lists it (decision 0056). Names and ids only: none of
   * it opens a resource. Optional, for implementations made before it.
   */
  grantedTo?(context: ExecutionContext, subject: Subject): Promise<{ type: string; id: string; role: Role }[]>;
  /** The resources of a type granted to the caller directly, by name, by a group or as a member: what is shared with them. */
  sharedWith(context: ExecutionContext, type: string): Promise<string[]>;
  /** Internal catalog input only. May include hidden or missing resources. Never return these ids to a caller.
   * Resolve placements and check reach with the original context before using any entry. */
  grantCandidates?(context: ExecutionContext, type: string): Promise<string[]>;
  /** Forgets the grants and settings of resources that are gone. */
  forget(workspace: string, type: string, ids: string[]): Promise<void>;
  /**
   * Protection as a policy extension (EN2, AUTH-12, decision 0044): refuses the content of a resource under a protected
   * place unless the context carries a fresh proof of a browser key of the caller's that is approved for every protected
   * place above it, verified within the protection's interval, and, for an export that asks for it, just now. Every
   * module that serves content asks it after `check`, with what the content is for; work without a browser, a
   * program's, an agent's, the index's, a cover's, is refused with "protected: open it in an approved browser".
   * Openings and refusals are in the audit. Optional, for implementations made before it.
   */
  protect?(context: ExecutionContext, resource: ResourceRef, use: ContentUse): Promise<void>;
  /**
   * The protected places a resource is under, nearest first, whoever asks: for what lists names without their content,
   * and for work that runs without a person. Empty when none is.
   */
  protectedPlaces?(workspace: string, resource: ResourceRef): Promise<ProtectedPlace[]>;
  /** Which of these resources of one type are under a protected place, for a list: one read for all of them. */
  protectedAmong?(workspace: string, type: string, placements: Map<string, Placement>): Promise<Set<string>>;

  /*
   * Parts of a resource (decision 0095; @open-workspace/core/parts): something inside a resource kept from change apart
   * from the rest, decided as a narrowing under it. Optional, for implementations made before them. Nothing here
   * changes how a resource itself is decided.
   */
  /**
   * A kind of part under a registered type of resource: `{ type: "office.part", parent: "drive.file" }`. `ready` is
   * the owning module's, asked before the parts of a parent are counted for a copy: it reports what the parent's
   * content binds, where nobody has looked since the content came.
   */
  registerParts?(kind: PartKind, ready?: (workspace: string, parent: string) => Promise<void>): void;
  /**
   * Makes a part: `protect` on its parent. It names its maker, unless they own the parent, and whom the draft names,
   * each checked as a grant on the parent would be. It is in effect once its parent's content binds it (`boundParts`).
   */
  createPart?(context: ExecutionContext, draft: PartDraft): Promise<Part>;
  /** Changes a part's name, line or detail: managing it, which its maker and the parent's owner and managers do. */
  changePart?(context: ExecutionContext, part: ResourceRef, change: PartChange): Promise<Part>;
  /** The parts of a parent, or those of these ids: `read` on the parent. Parts not in its content are left out unless asked for. */
  partsOf?(context: ExecutionContext, type: string, parent: string, options?: { ids?: string[]; removed?: boolean }): Promise<Part[]>;
  /** What the caller may do with each of these ids under the parent, for the actions asked: one read for all of them. */
  decideParts?(context: ExecutionContext, type: string, parent: string, ids: string[], actions: string[]): Promise<Map<string, PartDecision>>;
  /** Refuses unless the caller may do the action with the part, naming the part and what drew the line. */
  checkPart?(context: ExecutionContext, part: ResourceRef, action: string): Promise<PartDecision>;
  explainPart?(context: ExecutionContext, part: ResourceRef): Promise<PartExplanation>;
  /** Whom a part names: `read` on the parent and `list_access` there, or managing the part. */
  partGrants?(context: ExecutionContext, part: ResourceRef): Promise<PartGrant[]>;
  /** Names a subject on a part: managing it, and the subject must be one a grant on the parent may name. */
  grantPart?(context: ExecutionContext, part: ResourceRef, subject: Subject): Promise<PartGrant[]>;
  /** Takes a subject off a part: managing it, or one's own. Its maker stays for as long as they may change the parent. */
  revokePart?(context: ExecutionContext, part: ResourceRef, subject: Subject): Promise<PartGrant[]>;
  /**
   * The parts in effect under a parent that the caller does not pass, of every kind registered under its type: what
   * keeps them from a whole copy (the owner's decision 4). Empty when there are none.
   */
  unpassedParts?(context: ExecutionContext, parent: ResourceRef): Promise<Part[]>;
  /**
   * For the module that owns the content: which parts of a parent its content holds now. They are in effect, and the
   * others out of it, so that a version restored or an undo keeps them. With `adding`, as before a change that binds
   * some is taken, the others stay as they are. `by` is who made the change.
   */
  boundParts?(workspace: string, type: string, parent: string, bound: string[], options?: { adding?: boolean; by?: ExecutionContext }): Promise<void>;
  /**
   * For the module that owns the content, when a parent's content holds parts that are not the parent's: makes a part
   * of it for each. Content new to the parent, a copy's or an import's, gets a new id for each, with the line of the
   * part it came from where that is in the same organization; with `keep`, for content the parent has had since before
   * its parts were kept, the id stays unless another parent's part has it. A part made so names nobody but `names`:
   * whom the original names is not the copy's audience. A part the parent has already stays as it is, and takes the name
   * the content gives it when it has none. Answers each part's id now, by the id the content holds.
   */
  adoptParts?(workspace: string, type: string, parent: string, found: { id: string; kind: string; name?: string; line?: Part["line"]; detail?: Record<string, unknown> }[],
    options: { by: string; names?: string; keep?: boolean }): Promise<Map<string, string>>;
}

export const AUTHORIZATION = token<Authorization>("workspace.authorization", "who may do what to which resource");
