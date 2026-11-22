import type { User } from "@open-workspace/core/api";
import type { PendingInvitation, WorkspaceRole, WorkspaceSummary } from "@open-workspace/core/organization";
import { token } from "./module.ts";

/*
 * Which organizations a person belongs to, for whoever turns a request into a principal: the accounts module when
 * people sign in, the server entry when there are no accounts. The organization module answers it and keeps the
 * organizations, memberships and invitations; the accounts module keeps only people and sessions. Neither imports
 * the other: both name this port.
 */
export interface Memberships {
  /** The organizations a person is an active member of, in the order they joined. */
  of(userId: string): Promise<WorkspaceSummary[]>;
  /** The active organization roles of these people, read together for a membership roster. */
  roles?(workspace: string, userIds: string[]): Promise<Map<string, WorkspaceRole>>;
  /**
   * Called each time someone signs in, once their account is stored. Accepts what the organizations' rules accept
   * for them: invitations to their verified address, a verified domain of theirs, an organization open to everyone
   * the deployment admits. A deployment's administrator who signs in while the first organization has no owner
   * becomes its owner.
   */
  admit(person: { user: User; emailVerified: boolean; administrator?: boolean }, now: number): Promise<void>;
  /** Invitations waiting for a person's verified address. */
  invitations(person: { user: User; emailVerified: boolean }, now: number): Promise<PendingInvitation[]>;
  /** Accepts or declines an invitation addressed to the person; answers with the organization joined, if any. */
  answer(person: { user: User; emailVerified: boolean }, invitation: string, accept: boolean, now: number): Promise<WorkspaceSummary | undefined>;
  /** The organization a deployment without accounts works in, with its one person as its owner. */
  local(): Promise<WorkspaceSummary>;
  /** The groups of an organization a person is in, directly or through other groups. */
  groupsOf(workspace: string, userId: string): Promise<string[]>;
  /**
   * The groups of an organization a person administers (W16, decision 0042): Admin lets them set, for those groups'
   * members, what the organization leaves open, and nothing else. An organization's administrators are not listed
   * here; they administer every group by their role.
   */
  groupsAdministered?(workspace: string, userId: string): Promise<string[]>;
  /** Whether a group of that id is the organization's, before something is kept for it. */
  hasGroup?(workspace: string, group: string): Promise<boolean>;
  /**
   * Who these people are, as their organization shows them: name, address and picture. For the names beside a
   * comment, a version and a cursor. Someone who is not a member is left out.
   */
  people(workspace: string, userIds: string[]): Promise<Person[]>;
}

/** A member as other members see them. */
export interface Person { id: string; name: string; email?: string; picture?: string }

/** The organization module provides it. */
export const MEMBERSHIPS = token<Memberships>("workspace.memberships", "which organizations a person belongs to");

/** Picks the organization a request works in: the one its session chose while still a member, else the first. */
export function chosen(workspaces: WorkspaceSummary[], preferred: string | undefined): WorkspaceSummary | undefined {
  return workspaces.find((workspace) => workspace.id === preferred) ?? workspaces[0];
}
