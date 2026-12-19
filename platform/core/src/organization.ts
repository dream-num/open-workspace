/*
 * Organizations and who belongs to them (ID-01 to ID-07). An account is a person; a membership is that person's
 * standing in one organization; an organization is the unit every file, setting, task and event belongs to. One
 * deployment holds several organizations, each made by the deployment's administrators. The words a person sees
 * say "organization"; the code and the database say "workspace", as `ExecutionContext.workspace` does.
 */

/**
 * What a member may do in the organization as a whole. `owner` and `admin` administer it; `member` uses it;
 * `guest` sees only what is shared with them and nothing of the directory. Permission on a file is a grant of
 * its own (W5) and is not one of these.
 */
export type WorkspaceRole = "owner" | "admin" | "member" | "guest";
export const workspaceRoles: readonly WorkspaceRole[] = ["owner", "admin", "member", "guest"];

/** Whether a role administers its organization: its members, groups, settings and domains. */
export const administers = (role: WorkspaceRole | undefined) => role === "owner" || role === "admin";

/** An organization as a member sees it: its name and their role in it. */
export interface WorkspaceSummary {
  id: string;
  name: string;
  role: WorkspaceRole;
}

/**
 * Who may join without an invitation. `invitation`: only those invited. `domain`: also anyone who signs in with
 * a verified address at one of the organization's verified domains. `anyone`: everyone the deployment lets sign
 * in, which is how a deployment behaved before it had organizations.
 */
export type JoinPolicy = "invitation" | "domain" | "anyone";
export const joinPolicies: readonly JoinPolicy[] = ["invitation", "domain", "anyone"];

/**
 * Who sees a group's members (PEO-009): `organization`, everyone who finds the group in the directory; `members`, only
 * the people in the group, directly or through a group it holds. The organization's administrators always do.
 * Its name, description and size are seen by everyone who finds the group either way.
 */
export type GroupMembersVisibility = "organization" | "members";
export const groupMembersVisibilities: readonly GroupMembersVisibility[] = ["organization", "members"];

/** A member's standing. Suspended members keep seats/grants but cannot sign in; departed members are archived for history and release seats (OFF1). */
export type MembershipState = "active" | "suspended" | "departed";
export const membershipStates: readonly MembershipState[] = ["active", "suspended", "departed"];

export interface Organization {
  id: string;
  name: string;
  joinPolicy: JoinPolicy;
  createdAt: number;
  /** Who sees a group's members (PE2). The stores always answer it; absent when made, which means `organization`. */
  groupMembers?: GroupMembersVisibility;
  /** Ordered business signatories, returned only to administrators who can maintain them. */
  headIds?: string[];
}

/** Roles to review before a person leaves. */
export interface MemberResponsibility {
  type: string;
  id: string;
  name: string;
  role: "responsible" | "maintainer";
}

export interface MemberResponsibilities {
  /** Assignment references only. The administrative directory controls access to grant details. */
  adminAssignments?: string[];
  assets?: MemberResponsibility[];
  organizationHead: boolean;
  departments: { id: string; name: string }[];
  groups: { id: string; name: string; role: "owner" | "manager"; lastOwner: boolean }[];
}

/** A person in an organization, as its administrators see them. */
export interface Member {
  /** Included only when an unrestricted administrator explicitly requests a handover preview. */
  responsibilities?: MemberResponsibilities;
  userId: string;
  name: string;
  email?: string;
  picture?: string;
  /** Short personal bio or signature on the account profile (migration 702). */
  bio?: string;
  /** How the name is read (pinyin, kana, a romanization), given by the member or an administrator (PE1). */
  reading?: string;
  role: WorkspaceRole;
  state: MembershipState;
  /** How they came to be a member: `invitation`, `domain`, `open`, `first`, `created` or `migrated`. */
  source: string;
  joinedAt: number;
  /** Job title on the member's organization profile (BP51). */
  title?: string;
  /** User id of the member's manager in the same organization (BP51). */
  managerId?: string;
  /** Organization employee identifier (BP51). */
  employeeId?: string;
  /** Organization cost center (BP51). */
  costCenter?: string;
  /** Organization employee type, e.g. full_time, contractor, intern (BP57 Step C). */
  employeeType?: string;
  /** Primary department id governing policy and delegated administration (BP51). */
  primaryDepartmentId?: string;
  /** Secondary department ids for directory and department groups (BP51). */
  secondaryDepartmentIds?: string[];
  /** Work phone number on the member's directory profile (BP38). */
  phone?: string;
  /** Office or work location on the member's directory profile (BP38). */
  location?: string;
  /** Whether the member is hidden from non-administrator directory searches and cards (BP38). */
  hiddenFromDirectory?: boolean;
  /** Custom organization-defined directory attribute values keyed by attribute key (BP38). */
  customAttributes?: Record<string, string | number | boolean>;
  /** When the member was marked as departed (OFF1). */
  departedAt?: number;
  /** Who marked the member as departed (OFF1). */
  departedBy?: string;
  /** When the departed member's personal snapshot was permanently erased (OFF1). */
  erasedAt?: number;
  /** True when the departed member's personal details have been anonymized/erased (OFF1). */
  erased?: boolean;
}

/** An address asked to join an organization, until its person signs in with it or it is withdrawn. */
export interface Invitation {
  id: string;
  workspace: string;
  email: string;
  role: WorkspaceRole;
  invitedBy: string;
  createdAt: number;
  expiresAt: number;
  /** Primary department assigned automatically when the invited member joins (BP51). */
  primaryDepartmentId?: string;
}

/** Where a partner should arrive after joining (FR3, SET-022). The invitation supplies the workspace. */
const invitationResourceTypes = ["drive.file", "chat.conversation"] as const;
export interface InvitationDestination {
  type: (typeof invitationResourceTypes)[number];
  id: string;
}

export const invitationDestinationSchema = {
  type: "object", required: ["type", "id"], additionalProperties: false,
  properties: {
    type: { enum: invitationResourceTypes },
    id: { type: "string", minLength: 1, maxLength: 200, description: "The document or Chat space in the organization being joined." },
  },
} as const;

/** A signed-in member's first-day destination in the active organization (SET-022, SET-025). */
export interface InvitationArrival { workspace: string; destination?: InvitationDestination }

export const invitationArrival = {
  id: "organization.invitation.arrival",
  description: "Find the current caller's accepted invitation destination in this organization. Returns just the current organization ID if the document or space cannot be opened.",
  input: { type: "object", additionalProperties: false, properties: {} },
  output: { type: "object", required: ["workspace"], additionalProperties: false, properties: { workspace: { type: "string" }, destination: invitationDestinationSchema } },
} as const;

/** Enter the caller's own accepted invitation; retries report the same arrival, without revealing its private provenance. */
export const enterInvitation = {
  id: "organization.invitation.enter",
  description: "Enter your accepted invitation destination after its owning app confirms you can still open it. Reports your arrival once for this invitation. A missing or inaccessible destination returns just this organization's ID.",
  input: { type: "object", required: ["destination"], additionalProperties: false, properties: { destination: invitationDestinationSchema } }, output: invitationArrival.output,
} as const;
export const invitationEntered = {
  type: "organization.invitation.entered", version: 1, resource: "organization.member",
  description: "A member entered their accepted invitation destination. The subject is that member. Target and inviter are private.",
  data: { type: "object", required: ["member"], additionalProperties: false, properties: { member: { type: "string" } } },
} as const;

/** The organization's welcome for the current member. Skill instructions and unpublished selections stay private. */
export interface MemberWelcomeView {
  workspace: string;
  line?: string;
  skills: { id: string; name: string; description: string }[];
}
export const memberWelcome = {
  id: "organization.welcome.get",
  description: "Read this organization's optional welcome line and the published skills selected for the signed-in member's introduction. Returns only skills available to this caller.",
  input: { type: "object", additionalProperties: false, properties: {} },
  output: {
    type: "object", required: ["workspace", "skills"], additionalProperties: false,
    properties: {
      workspace: { type: "string" }, line: { type: "string" },
      skills: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "name", "description"],
        properties: { id: { type: "string" }, name: { type: "string" }, description: { type: "string" } } } },
    },
  },
} as const;
export const memberWelcomeSettings = { line: "organization.welcomeLine", skills: "organization.welcomeSkills" } as const;

/** Input for a partner invitation. The ordinary invitation needs only the email address (plus primaryDepartmentId when the organization has active departments). */
export interface CreateInvitationInput {
  email: string;
  role?: WorkspaceRole;
  link?: boolean;
  destination?: InvitationDestination;
  primaryDepartmentId?: string;
}

export const createInvitationInput = {
  type: "object", required: ["email"], additionalProperties: false,
  properties: {
    email: { type: "string" }, role: { enum: workspaceRoles },
    link: { type: "boolean", description: "Answer a link to give the person, which works once and ends with the invitation." },
    destination: invitationDestinationSchema,
    primaryDepartmentId: { type: "string", minLength: 1, maxLength: 128, description: "Primary department id for the invited non-guest member. Required when the organization has active departments." },
  },
} as const;

/** An accepted invitation can lead to a resource the member may now open. A decline has no destination. */
export type InvitationAnswer =
  | { workspace: WorkspaceSummary; destination?: InvitationDestination }
  | { workspace: null; destination?: never };

export const invitationAnswerSchema = {
  type: "object", required: ["workspace"], additionalProperties: false,
  properties: {
    workspace: { anyOf: [
      { type: "null" },
      { type: "object", required: ["id", "name", "role"], additionalProperties: false,
        properties: { id: { type: "string" }, name: { type: "string" }, role: { enum: workspaceRoles } } },
    ] },
    destination: invitationDestinationSchema,
  },
  if: { properties: { workspace: { type: "null" } } },
  then: { properties: { destination: false } },
} as const;

/** An invitation as the invited person sees it, before they accept. */
export interface PendingInvitation {
  id: string;
  workspace: string;
  workspaceName: string;
  role: WorkspaceRole;
  invitedByName: string;
}

/** A domain an organization owns. Until it is verified it admits nobody. */
export interface OrganizationDomain {
  domain: string;
  workspace: string;
  /** The text a DNS TXT record of the domain must hold to verify it. */
  verification: string;
  verifiedAt?: number;
  addedAt: number;
}

/** Whether a group is manually managed, automatically synchronized from a department (BP51; DEP-022), or computed by a dynamic membership rule (BP57 Step C). */
export type GroupKind = "standard" | "department" | "dynamic";
export const groupKinds: readonly GroupKind[] = ["standard", "department", "dynamic"];

/** A group of members, which can be given access as one and can hold other groups. */
export interface Group {
  /** Separate from membership source and any policy attached to a collaboration group. */
  policyOnly?: boolean;
  id: string;
  workspace: string;
  name: string;
  email?: string;
  description?: string;
  createdAt: number;
  /** How many members it has directly. */
  memberCount: number;
  /** `standard` for manually managed groups; `department` for automatic department groups (BP51); `dynamic` for rule-computed groups (BP57 Step C). */
  kind?: GroupKind;
  /** For `department` groups: the department id this group tracks. */
  departmentId?: string;
  /** For `department` groups: true for "this department and below", false for "this department only". */
  includeDescendants?: boolean;
  /** For `dynamic` groups: canonical human-readable CEL-compatible membership rule expression. */
  ruleExpression?: string;
  /** For `dynamic` groups: epoch milliseconds when membership was last recomputed. */
  lastEvaluatedAt?: number;
  /** True when one or more IT policy exceptions are attached to this group, locking membership to IT administrators (BP51, 7.8a). */
  membershipLocked?: boolean;
  /** Setting keys currently locking this group's membership to IT administrators. */
  membershipLockSettings?: string[];
}

/** A member of a group: a person (with optional business role: owner, manager or member), or another group. */
export interface GroupMember {
  kind: "user" | "group";
  id: string;
  name: string;
  email?: string;
  /** A user without an explicit role is an ordinary member. Nested groups have no role. */
  role?: "owner" | "manager" | "member";
}

/** The text a domain's TXT record carries to prove the organization holds it. */
export const verificationRecord = (token: string) => `open-workspace-verification=${token}`;

/** An address's domain, in lower case, or `undefined` when it has none. */
export const domainOf = (email: string | undefined) => email?.split("@")[1]?.trim().toLowerCase() || undefined;

/** A domain as people type it, checked: letters, digits and dashes in labels, at least one dot. */
export const DOMAIN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
