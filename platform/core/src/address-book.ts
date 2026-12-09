import { agentFaceSchema, type AgentFace } from "./agent-face.ts";
import type { JsonSchema } from "./capability.ts";
import { directoryMemberStates, type DirectoryCard, type DirectoryEntry, type DirectoryKind, type DirectoryMemberState } from "./people.ts";

/*
 * Unified address-book contract across the workspace (BP50; CNT-001 to CNT-012):
 * Aggregates organization directory members (respecting BP51 directoryVisibility),
 * visible groups (respecting BP25 discoverable and BP51 directoryVisibility),
 * members' agents, personal contacts, auto-captured Other contacts,
 * administrator-managed shared external contacts, and personal contact labels.
 */

export const addressBookSources = ["directory", "group", "agent", "contact", "other", "external", "label"] as const;
export type AddressBookSource = (typeof addressBookSources)[number];

export const addressBookKinds = ["person", "group", "agent", "label"] as const;
export type AddressBookKind = (typeof addressBookKinds)[number];

export const ADDRESS_BOOK_SEARCH_LIMIT = 50;
export const ADDRESS_BOOK_RESOLVE_LIMIT = 100;

export interface AddressBookEntry {
  kind: AddressBookKind;
  source: AddressBookSource;
  /** Unique identifier: userId/groupId/agentId for directory, or prefixed (`contact:<id>`, `other:<id>`, `external:<id>`, `label:<id>`). */
  id: string;
  /** Underlying record identifier for contacts, other contacts, shared external contacts, or labels. */
  contactId?: string;
  name: string;
  email?: string;
  emails?: string[];
  phone?: string;
  picture?: string;
  reading?: string;
  title?: string;
  company?: string;
  departmentId?: string;
  departmentPath?: string;
  guest?: true;
  /** Lifecycle standing of a directory person (absent implies active; OFF1, OFF2). */
  memberState?: DirectoryMemberState;
  /** When a departed member left the organization (OFF1, OFF2). */
  departedAt?: number;
  of?: string;
  ofName?: string;
  ofPicture?: string;
  ofState?: DirectoryMemberState;
  organizationAgent?: true;
  face?: AgentFace;
  memberCount?: number;
  /** Expanded emails when `source === "label"` (for Mail / Calendar / Drive sharing). */
  memberEmails?: string[];
  /** Matching workspace member userIds when `source === "label"` (for Drive / Calendar sharing). */
  memberUserIds?: string[];
  labels?: { id: string; name: string }[];
  rank?: "place" | "recent" | "directory" | "contact" | "other" | "external" | "label";
}

export interface AddressBookCard extends AddressBookEntry {
  phones?: { value: string; e164?: string; kind?: string }[];
  addresses?: { country: string; lines: string[]; locality?: string; region?: string; postalCode?: string; formatted?: string }[];
  notes?: string;
  groups?: { id: string; name: string }[];
  timeZone?: string;
  manager?: { id: string; name: string };
  directReportCount?: number;
  description?: string;
  groupKind?: "standard" | "department";
  departmentGroupId?: string;
  includeDescendants?: boolean;
  membersVisible?: boolean;
  members?: DirectoryCard["members"];
  membersMore?: boolean;
  administers?: boolean;
  /** Present on `other` / `external` / `directory` cards to indicate whether already saved in personal contacts. */
  inPersonalContacts?: boolean;
}

export interface AddressBookSearchInput {
  query?: string;
  sources?: AddressBookSource[];
  kinds?: AddressBookKind[];
  among?: string[];
  recent?: string[];
  limit?: number;
}

export interface AddressBookSearchResult {
  results: AddressBookEntry[];
  more: boolean;
}

export interface AddressBookResolveInput {
  ids?: string[];
  emails?: string[];
}

export interface AddressBookResolveResult {
  entries: AddressBookCard[];
}

export interface DirectoryBrowseFilter {
  query?: string;
  departmentId?: string;
  includeDescendants?: boolean;
  groupId?: string;
  after?: string;
  limit?: number;
}

export interface DirectoryBrowseResult {
  entries: AddressBookEntry[];
  departments: { id: string; name: string; displayPath: string }[];
  groups: { id: string; name: string; email?: string; memberCount: number }[];
  directoryRestricted: boolean;
  next?: string;
}

/** Converts a DirectoryEntry into an AddressBookEntry with the matching source tag. */
export function fromDirectoryEntry(entry: DirectoryEntry): AddressBookEntry {
  const source: AddressBookSource = entry.kind === "group" ? "group" : entry.kind === "agent" ? "agent" : "directory";
  return {
    kind: entry.kind as DirectoryKind,
    source,
    id: entry.id,
    name: entry.name,
    ...(entry.email ? { email: entry.email } : {}),
    ...(entry.picture ? { picture: entry.picture } : {}),
    ...(entry.reading ? { reading: entry.reading } : {}),
    ...(entry.guest ? { guest: true as const } : {}),
    ...(entry.memberState ? { memberState: entry.memberState } : {}),
    ...(entry.departedAt !== undefined ? { departedAt: entry.departedAt } : {}),
    ...(entry.of ? { of: entry.of } : {}),
    ...(entry.ofName ? { ofName: entry.ofName } : {}),
    ...(entry.ofPicture ? { ofPicture: entry.ofPicture } : {}),
    ...(entry.ofState ? { ofState: entry.ofState } : {}),
    ...(entry.organizationAgent ? { organizationAgent: true as const } : {}),
    ...(entry.face ? { face: entry.face } : {}),
    ...(entry.memberCount !== undefined ? { memberCount: entry.memberCount } : {}),
    ...(entry.rank ? { rank: entry.rank } : {}),
  };
}

export const addressBookCapabilityIds = {
  search: "contacts.addressbook.search",
  resolve: "contacts.addressbook.resolve",
  directory: "contacts.directory.list",
} as const;

export const contactsSettingKeys = {
  autoCaptureOther: "contacts.otherContacts.autoCapture",
  carddavEnabled: "contacts.carddav.enabled",
} as const;

const str = { type: "string" } as const;

export const addressBookEntrySchema: JsonSchema = {
  type: "object",
  required: ["kind", "source", "id", "name"],
  properties: {
    kind: { enum: [...addressBookKinds], description: "Person, group, agent or personal contact label." },
    source: { enum: [...addressBookSources], description: "Origin of this entry: directory, group, agent, contact, other, external or label." },
    id: str,
    contactId: str,
    name: str,
    email: str,
    emails: { type: "array", items: str },
    phone: str,
    picture: str,
    reading: str,
    title: str,
    company: str,
    departmentId: str,
    departmentPath: str,
    guest: { type: "boolean" },
    memberState: { enum: [...directoryMemberStates] },
    departedAt: { type: "number" },
    of: str,
    ofName: str,
    ofPicture: str,
    ofState: { enum: [...directoryMemberStates] },
    organizationAgent: { type: "boolean" },
    face: agentFaceSchema,
    memberCount: { type: "integer", minimum: 0 },
    memberEmails: { type: "array", items: str },
    memberUserIds: { type: "array", items: str },
    labels: { type: "array", items: { type: "object", required: ["id", "name"], properties: { id: str, name: str } } },
    rank: { enum: ["place", "recent", "directory", "contact", "other", "external", "label"] },
  },
};

export const addressBookCardSchema: JsonSchema = {
  ...addressBookEntrySchema,
  properties: {
    ...(addressBookEntrySchema.properties as Record<string, JsonSchema>),
    phones: { type: "array", items: { type: "object", required: ["value"], properties: { value: str, e164: str, kind: str } } },
    addresses: {
      type: "array",
      items: {
        type: "object",
        required: ["country", "lines"],
        properties: { country: str, lines: { type: "array", items: str }, locality: str, region: str, postalCode: str, formatted: str },
      },
    },
    notes: str,
    groups: { type: "array", items: { type: "object", required: ["id", "name"], properties: { id: str, name: str } } },
    timeZone: str,
    manager: { type: "object", required: ["id", "name"], properties: { id: str, name: str } },
    directReportCount: { type: "integer", minimum: 0 },
    description: str,
    groupKind: { enum: ["standard", "department"] },
    departmentGroupId: str,
    includeDescendants: { type: "boolean" },
    membersVisible: { type: "boolean" },
    members: { type: "array", items: { type: "object" } },
    membersMore: { type: "boolean" },
    administers: { type: "boolean" },
    inPersonalContacts: { type: "boolean" },
  },
};
