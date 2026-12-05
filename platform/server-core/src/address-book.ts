import type {
  AddressBookCard, AddressBookEntry, AddressBookResolveInput, AddressBookResolveResult,
  AddressBookSearchInput, AddressBookSearchResult, DirectoryBrowseFilter, DirectoryBrowseResult,
} from "@open-workspace/core/address-book";
import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "./module.ts";

/*
 * Core address-book ports (BP50; CNT-001 to CNT-012):
 *
 * - `ADDRESS_BOOK_DIRECTORY` is provided by `organization` and exposes visibility-scoped
 *   reads of organization members, departments, visible groups (BP25 + BP51), and agents.
 * - `ADDRESS_BOOK` is provided by `contacts` (with `"on-use"` lookup so Mail, Drive,
 *   Calendar, Meet, Chat, and Copilot can consume it without circular module dependencies)
 *   and unifies personal contacts, auto-captured Other contacts, admin-managed shared
 *   external contacts, labels, and the visibility-scoped organization directory.
 */

export type InteractionSource = "mail" | "drive" | "calendar" | "chat";

export interface InteractionPerson {
  email: string;
  name?: string;
}

/** Provided by `organization` for visibility-enforced directory browsing and resolution. */
export interface AddressBookDirectoryPort {
  /** Browses active members, visible departments and visible groups under BP51 directoryVisibility and BP25 discoverable. */
  browse(context: ExecutionContext, filter: DirectoryBrowseFilter): Promise<DirectoryBrowseResult>;
  /** Searches visible directory members, visible groups (BP25 + BP51), and agents. */
  search(context: ExecutionContext, input: {
    query?: string;
    includePeople?: boolean;
    includeGroups?: boolean;
    includeAgents?: boolean;
    among?: string[];
    recent?: string[];
    limit?: number;
  }): Promise<{ entries: AddressBookEntry[]; more: boolean }>;
  /** Resolves directory user/group/agent ids into rich cards under the caller's visibility rules. */
  cards(context: ExecutionContext, ids: string[]): Promise<AddressBookCard[]>;
  /** Returns visible department ids for the caller (`undefined` = all visible; empty Set = none). */
  visibleDepartmentIds(context: ExecutionContext): Promise<Set<string> | undefined>;
  /**
   * Returns the concrete set of department ids matching the caller's own department memberships
   * (including ancestor departments and delegated admin scopes, intersected with `visibleDepartmentIds`
   * when directory visibility is restricted). Used to enforce department-scoped external contacts
   * even under default `directoryVisibility = "everyone"`.
   */
  memberDepartmentScopes(context: ExecutionContext): Promise<Set<string>>;
  /** Maps lowercased email addresses to active non-guest organization members visible to `context`. */
  membersByEmail(context: ExecutionContext, emails: string[]): Promise<Map<string, { userId: string; name: string; email: string }>>;
  /** Maps user ids to active organization member email and name in `workspace`. */
  membersById(workspace: string, userIds: string[]): Promise<Map<string, { userId: string; name: string; email?: string }>>;
}

/** Provided by `contacts` for unified address-book autocomplete, resolution, label expansion and interaction capture. */
export interface AddressBookPort {
  search(context: ExecutionContext, input: AddressBookSearchInput): Promise<AddressBookSearchResult>;
  resolve(context: ExecutionContext, input: AddressBookResolveInput): Promise<AddressBookResolveResult>;
  expandLabel(context: ExecutionContext, labelId: string): Promise<{ label: { id: string; name: string }; emails: string[]; userIds: string[] } | undefined>;
  /** Auto-captures people the caller mailed, shared with, or invited into Other contacts when enabled. */
  recordInteraction(context: ExecutionContext, input: { people: InteractionPerson[]; source: InteractionSource }): Promise<void>;
}

export const ADDRESS_BOOK_DIRECTORY = token<AddressBookDirectoryPort>(
  "workspace.addressBookDirectory",
  "visibility-scoped organization directory for the workspace address book",
  "on-use",
);

export const ADDRESS_BOOK = token<AddressBookPort>(
  "workspace.addressBook",
  "unified workspace address book (directory, groups, personal contacts, other contacts, shared external contacts and labels)",
  "on-use",
);
