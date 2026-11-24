import type { MailProviderKind, SendOutcome } from "@open-workspace/mail-contracts";
import { token } from "@open-workspace/server-core/module";

/*
 * What Mail keeps in the workspace's database (E2; modules/mail/DESIGN.md, "Data"): which person has which mailbox,
 * the shared mailboxes with their members' rights, and each send until its outcome is known. The mail itself stays
 * with its provider; nothing here holds a subject, a body or a file.
 */

/** A person's own mailbox at a provider, as an administrator gave it to them (MAIL-007, MAIL-010). */
export interface MailBindingRecord {
  workspace: string;
  user: string;
  address: string;
  provider: MailProviderKind;
  state: "active" | "reconnect";
  createdAt: number;
}

/** A shared mailbox such as support@ (MAIL-024). */
export interface SharedMailboxRecord {
  workspace: string;
  address: string;
  name: string;
  provider: MailProviderKind;
  createdBy: string;
  createdAt: number;
}

/** What one member may do in a shared mailbox: what the workspace says, which the provider is brought in line with. */
export interface SharedMemberRecord {
  workspace: string;
  address: string;
  user: string;
  read: boolean;
  sendAs: boolean;
  manage: boolean;
  updatedAt: number;
}

/**
 * One send (MAIL-021), kept from before it is submitted until its outcome is known, so that the same send tried again
 * is never submitted twice. `fingerprint` tells the same send from another one given the same id.
 */
export interface MailSendRecord {
  workspace: string;
  id: string;
  user: string;
  mailbox: string;
  from: string;
  messageId: string;
  kind: "new" | "reply" | "forward";
  fingerprint: string;
  state: "pending" | SendOutcome["state"];
  outcome?: SendOutcome;
  createdAt: number;
  updatedAt: number;
}

export interface MailRepository {
  /** People's mailboxes: one person's, oldest first, or the organization's. */
  bindings(workspace: string, user?: string): Promise<MailBindingRecord[]>;
  /** Adds a binding or changes its state; one there already keeps when it was made. */
  putBinding(binding: MailBindingRecord): Promise<void>;
  /** Answers whether there was one to remove. */
  removeBinding(workspace: string, user: string, address: string): Promise<boolean>;
  sharedMailboxes(workspace: string): Promise<SharedMailboxRecord[]>;
  sharedMailbox(workspace: string, address: string): Promise<SharedMailboxRecord | undefined>;
  /** Adds a shared mailbox; answers false when the organization has it already. */
  addSharedMailbox(shared: SharedMailboxRecord): Promise<boolean>;
  /** Removes a shared mailbox and its members. */
  removeSharedMailbox(workspace: string, address: string): Promise<void>;
  /** A shared mailbox's members, by their ids. */
  members(workspace: string, address: string): Promise<SharedMemberRecord[]>;
  /** The shared mailboxes one person is a member of. */
  memberships(workspace: string, user: string): Promise<SharedMemberRecord[]>;
  /** Adds a member or changes their rights. */
  putMember(member: SharedMemberRecord): Promise<void>;
  removeMember(workspace: string, address: string, user: string): Promise<void>;
  send(workspace: string, id: string): Promise<MailSendRecord | undefined>;
  /** Keeps a new send; answers false when one with its id is there already. */
  addSend(send: MailSendRecord): Promise<boolean>;
  /** Changes a send's state and outcome. */
  updateSend(send: MailSendRecord): Promise<void>;
  removeSend(workspace: string, id: string): Promise<void>;
  atomically<T>(change: (store: MailRepository) => Promise<T>): Promise<T>;
}

export const MAIL_REPOSITORY = token<MailRepository>("mail.repository", "where Mail keeps people's mailboxes, shared mailboxes and sends");
