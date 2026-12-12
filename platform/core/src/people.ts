import { agentFaceSchema, type AgentFace } from "./agent-face.ts";
import type { CapabilityDefinition, JsonSchema } from "./capability.ts";

/*
 * The directory every app finds people in (PEO-001, PEO-002, PEO-003, PEO-008; decision 0030). The organization module
 * answers it; the picker, the @ behavior and the person card of the client core read it; programs and agents call the
 * same capabilities over MCP, the command line and flows. What one caller finds follows the organization's rule of who
 * may find whom, decided on the server for every call:
 *
 * - a member finds the organization: its active members and guests, its groups, and the members' agents;
 * - a guest, and a service account standing as one, finds only the people they share a conversation, document or
 *   to-do with, as the modules that keep those places say, and themselves; no group and no agent;
 * - nobody finds anyone of another organization.
 *
 * Someone the caller may not find and someone who does not exist are answered the same way: left out.
 *
 * Names are matched as the reader's language matches them (G5), from the start of the name, of each of its words, of a
 * reading given for it (pinyin, kana, a romanization) with its initials, and of the address before the @.
 */

/** What the directory holds. */
export type DirectoryKind = "person" | "group" | "agent";
export const directoryKinds: readonly DirectoryKind[] = ["person", "group", "agent"];

/** Why an entry stands where it does in an answer: in the place first, then worked with recently, then the directory. */
export type DirectoryRank = "place" | "recent" | "directory";

/** Lifecycle standing surfaced on directory entries and person cards (OFF1, OFF2). */
export const directoryMemberStates = ["active", "suspended", "departed", "erased"] as const;
export type DirectoryMemberState = (typeof directoryMemberStates)[number];

/** One person, group or agent as the directory shows it. */
export interface DirectoryEntry {
  kind: DirectoryKind;
  id: string;
  name: string;
  email?: string;
  picture?: string;
  /** How the name is read, given by the person or an administrator: pinyin, kana, a romanization. */
  reading?: string;
  /** A person who is a guest of the organization, marked as such wherever they are offered. */
  guest?: true;
  /** Lifecycle standing of a person in this organization (absent implies active). */
  memberState?: DirectoryMemberState;
  /** When a departed member left the organization (OFF1, OFF2). */
  departedAt?: number;
  /** For an agent: the member it belongs to, by id, and their name/picture/standing. */
  of?: string;
  ofName?: string;
  ofPicture?: string;
  ofState?: DirectoryMemberState;
  /** True when an agent entry represents an organization agent rather than a personal agent (AGV0). */
  organizationAgent?: true;
  /** Visual face of an agent entry for rendering composite avatars (AGV0). */
  face?: AgentFace;
  /** For a group: how many members it has directly. */
  memberCount?: number;
  /** In a search's answer: why it stands where it does. */
  rank?: DirectoryRank;
}

/**
 * A member of a group as the group card shows it (PEO-009): a person, or a group it holds, with that group's own
 * members under it, so that someone who is in a group through another one is shown under that one.
 */
export interface GroupCardMember {
  kind: "person" | "group";
  id: string;
  name: string;
  email?: string;
  picture?: string;
  /** A person who is a guest of the organization. */
  guest?: true;
  /** For a group it holds: how many members that group has directly. */
  memberCount?: number;
  /** For a group it holds: its members, shown the same way. */
  members?: GroupCardMember[];
}

/** What the person card shows (PEO-002) and the group card (PEO-009), under the same rule as the directory. */
export interface DirectoryCard extends DirectoryEntry {
  /**
   * For a person: the groups they are in, directly or through other groups, as far as the reader may see groups and
   * those groups' members: a group whose members the organization shows only to its members is left out for others.
   */
  groups?: { id: string; name: string }[];
  /** For a person: their short personal bio or signature (migration 702). */
  bio?: string;
  /** For a person: the display name of the organization they belong to in this directory. */
  organizationName?: string;
  /** For a person: their time zone, for their local time. */
  timeZone?: string;
  /** For a person: their job title on the organization profile (BP51; DEP-024). */
  title?: string;
  /** For a person: their visible primary department id (BP51; DEP-024). */
  departmentId?: string;
  /** For a person: their visible primary department's Google-style display path (BP51; DEP-024). */
  departmentPath?: string;
  /** For a person: their direct manager in the same organization (BP51; DEP-024). */
  manager?: { id: string; name: string };
  /** For a person: how many active members report directly to them (BP51; DEP-024). */
  directReportCount?: number;
  /** For a person: work phone number when visible under directory settings (BP38). */
  phone?: string;
  /** For a person: work location when visible under directory settings (BP38). */
  location?: string;
  /** For a person: employee identifier when visible under directory settings (BP38). */
  employeeId?: string;
  /** For a person: cost center when visible under directory settings (BP38). */
  costCenter?: string;
  /** For a person: visible custom directory attribute values keyed by attribute key (BP38). */
  customAttributes?: Record<string, string | number | boolean>;
  /** For a group: what it is for. */
  description?: string;
  /** For a group: `standard` or `department` (automatically synchronized from a department, BP51; DEP-022). */
  groupKind?: "standard" | "department";
  /** For a department group: the department id it tracks. */
  departmentGroupId?: string;
  /** For a department group: whether it includes descendant departments. */
  includeDescendants?: boolean;
  /**
   * For a group: whether the reader may see who is in it. The organization decides whether everyone who finds the
   * group does, or only its members (`Organization.groupMembers`); the organization's administrators always do.
   * A reader who may not sees its name, description and size only.
   */
  membersVisible?: boolean;
  /** For a group whose members the reader may see: the people and groups in it, at most `GROUP_CARD_MEMBERS` in all. */
  members?: GroupCardMember[];
  /** Whether the group has more members, at any depth, than `members` shows. */
  membersMore?: boolean;
  /** For a group: whether the reader administers it, as the organization's administrators do; its card then links to its page in Admin. */
  administers?: boolean;
  /** For a group: true when one or more IT policy exceptions lock its membership to IT administrators (BP51, 7.8a). */
  membershipLocked?: boolean;
  /** For a group: setting keys currently locking its membership to IT administrators. */
  membershipLockSettings?: string[];
}

export interface PeopleSearchInput {
  /** What was typed after the @, or in a field that picks people. Empty: the people in the place, then recent ones, then the directory. */
  query?: string;
  /** What the place accepts. All kinds when absent. */
  kinds?: DirectoryKind[];
  /** Restrict matches to these visible directory IDs. An empty array matches nothing. */
  ids?: string[];
  /** The people already in the place: the conversation, the document, the to-do. Ranked first; never widens what the caller finds. */
  among?: string[];
  /** The people the caller worked with recently, most recent first. Ranked next; never widens what the caller finds. */
  recent?: string[];
  /** At most this many, up to 50. 20 when absent. */
  limit?: number;
  /** Skip this many visible matches in the same search order. */
  offset?: number;
}

export interface PeopleSearchResult {
  results: DirectoryEntry[];
  /** Whether more matched than were returned. */
  more: boolean;
}

export interface PeopleGetResult {
  /** The cards of the ids the caller may find, in the order asked. Ids they may not find are left out, as unknown ones are. */
  people: DirectoryCard[];
}

/** The longest reading kept, in characters. */
export const READING_LIMIT = 200;
/** The most entries one search answers with. */
export const SEARCH_LIMIT = 50;
/** The most ids one `get` reads. */
export const GET_LIMIT = 100;
/** The most members, people and groups at every depth together, one group card lists. */
export const GROUP_CARD_MEMBERS = 50;

const text = { type: "string" } as const;
export const directoryEntrySchema: JsonSchema = {
  type: "object", required: ["kind", "id", "name"],
  properties: {
    kind: { enum: [...directoryKinds], description: "A person, a group, or a member's agent." },
    id: { type: "string", description: "The user id, group id or agent id, as a mention names it." },
    name: text, email: text, picture: text,
    reading: { type: "string", description: "How the name is read: pinyin, kana or a romanization." },
    guest: { type: "boolean", description: "A person who is a guest of the organization." },
    memberState: { enum: [...directoryMemberStates], description: "Lifecycle standing of a person in this organization." },
    departedAt: { type: "number", description: "When a departed member left the organization, in milliseconds since the epoch." },
    of: { type: "string", description: "For an agent: the user id of the member it belongs to." },
    ofName: { type: "string", description: "For an agent: the name of the member it belongs to." },
    ofPicture: { type: "string", description: "For an agent: the avatar picture URL of the member it belongs to, when visible." },
    ofState: { enum: [...directoryMemberStates], description: "For an agent: the lifecycle standing of the member it belongs to." },
    organizationAgent: { type: "boolean", description: "True when the agent belongs to the organization rather than an individual member." },
    face: agentFaceSchema,
    memberCount: { type: "number", description: "For a group: how many members it has directly." },
    rank: { enum: ["place", "recent", "directory"], description: "Why it stands where it does: in the place, recent, or from the directory." },
  },
};
const groupCardMemberSchema: JsonSchema = {
  type: "object", required: ["kind", "id", "name"],
  properties: {
    kind: { enum: ["person", "group"], description: "A person, or a group the group holds." },
    id: text, name: text, email: text, picture: text,
    guest: { type: "boolean", description: "A person who is a guest of the organization." },
    memberCount: { type: "number", description: "For a held group: how many members it has directly." },
    members: { type: "array", items: { type: "object" }, description: "For a held group: its members, in the same shape." },
  },
};
export const directoryCardSchema: JsonSchema = {
  ...directoryEntrySchema,
  properties: {
    ...directoryEntrySchema.properties as Record<string, unknown>,
    groups: { type: "array", items: { type: "object", required: ["id", "name"], properties: { id: text, name: text } }, description: "The person's groups." },
    bio: { type: "string", description: "For a person: their short personal bio or signature." },
    organizationName: { type: "string", description: "For a person: the display name of the organization." },
    timeZone: { type: "string", description: "The person's time zone, as an IANA name, for their local time." },
    title: { type: "string", description: "For a person: their job title in the organization." },
    departmentId: { type: "string", description: "For a person: their visible primary department id." },
    departmentPath: { type: "string", description: "For a person: their visible primary department path, such as /Sales/East." },
    manager: { type: "object", required: ["id", "name"], properties: { id: text, name: text }, description: "For a person: their direct manager in the organization." },
    directReportCount: { type: "integer", minimum: 0, description: "For a person: how many active members report directly to them." },
    phone: { type: "string", description: "For a person: work phone number when visible under directory settings." },
    location: { type: "string", description: "For a person: office or work location when visible under directory settings." },
    employeeId: { type: "string", description: "For a person: employee identifier when visible under directory settings." },
    costCenter: { type: "string", description: "For a person: cost center when visible under directory settings." },
    customAttributes: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] }, description: "For a person: visible custom directory attribute values." },
    description: { type: "string", description: "For a group: what it is for." },
    groupKind: { enum: ["standard", "department"], description: "For a group: standard or automatic department group." },
    departmentGroupId: { type: "string", description: "For a department group: the department id it tracks." },
    includeDescendants: { type: "boolean", description: "For a department group: whether descendant departments are included." },
    membersVisible: { type: "boolean", description: "For a group: whether the caller may see who is in it, by the organization's rule." },
    members: { type: "array", items: groupCardMemberSchema, description: `For a group whose members the caller may see: the people and the groups in it, each held group with its own members under it; at most ${GROUP_CARD_MEMBERS} in all.` },
    membersMore: { type: "boolean", description: "For a group: whether it has more members than members lists." },
    administers: { type: "boolean", description: "For a group: whether the caller administers it, and may open its page in Admin." },
    membershipLocked: { type: "boolean", description: "For a group: whether IT policy exceptions lock its membership to IT administrators." },
    membershipLockSettings: { type: "array", items: text, description: "For a group: setting keys locking its membership to IT administrators." },
  },
};

const ids = (description: string, maxItems: number): JsonSchema => ({ type: "array", items: { type: "string" }, maxItems, description });
const base = { version: 1, module: "organization", execution: "inline", openWorld: false, channels: ["http", "mcp", "cli", "automation"] } as const;

/** The directory's capabilities, as programs and the page call them. */
export const peopleCapabilities = {
  search: {
    ...base, id: "organization.people.search", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "organization.directory" }],
    description: "Finds people, groups and members' agents of the organization by the start of a name, of a word of it, of its reading (pinyin, kana) or its initials, or of an address. A member finds the organization; a guest or a service account finds only the people they share a conversation, document or to-do with. Answers with the matches, the people already in the place (among) first, then recent ones, then the directory, each marked with why, and whether more matched.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        query: { type: "string", maxLength: 200, description: "What was typed. Empty lists the place, then recent people, then the directory." },
        kinds: { type: "array", items: { enum: [...directoryKinds] }, description: "What the place accepts; every kind when absent." },
        ids: ids("Only match visible entries with these ids. An empty list matches nothing.", GET_LIMIT),
        among: ids("User ids of the people already in the place, ranked first. Never widens what the caller may find.", 500),
        recent: ids("User ids the caller worked with recently, most recent first, ranked next. Never widens what the caller may find.", 50),
        limit: { type: "integer", minimum: 1, maximum: SEARCH_LIMIT, description: "At most this many; 20 when absent." },
        offset: { type: "integer", minimum: 0, description: "Skip this many visible matches in the same search order. Defaults to zero." },
      },
    },
    output: { type: "object", required: ["results", "more"], properties: { results: { type: "array", items: directoryEntrySchema }, more: { type: "boolean" } } },
  },
  get: {
    ...base, id: "organization.people.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "organization.directory" }],
    description: "The cards of people, groups or members' agents by id, as a mention names them: name, address, picture, reading, a person's groups and time zone, a group's description and size, an agent's person. A group's card also says whether the caller administers it and, where the organization lets the caller see them, its members and groups it holds with their members under them. Ids the caller may not find are left out exactly as ids that do not exist, so a name is drawn from an id only for whom the caller may find.",
    input: { type: "object", required: ["ids"], additionalProperties: false, properties: { ids: { ...ids("The ids to read.", GET_LIMIT), minItems: 1 } } },
    output: { type: "object", required: ["people"], properties: { people: { type: "array", items: directoryCardSchema } } },
  },
  update: {
    ...base, id: "organization.people.update", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "organization.directory", reaches: ["people"] }],
    description: "Sets how a member's name is read, in pinyin, kana or a romanization, so that people find them by it and by its initials. Each member sets their own; the organization's administrators set anyone's by userId. An empty reading removes it. Answers with the member's card.",
    input: {
      type: "object", required: ["reading"], additionalProperties: false,
      properties: {
        userId: { type: "string", description: "The member whose reading it is; the caller when absent." },
        reading: { type: "string", maxLength: READING_LIMIT, description: "The reading, such as \"Wang Xiaoming\" or \"やまだ はなこ\"; empty to remove it." },
      },
    },
    output: directoryCardSchema,
  },
} satisfies Record<string, CapabilityDefinition>;
