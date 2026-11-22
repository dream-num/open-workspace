import type { Address, DeliveryRecord, Folder, MailQuery, Message, OutgoingAttachment, ProviderAbilities, ProviderKind, ThreadPage } from "@open-workspace/mail-contracts";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { MailboxRecord } from "../repository.ts";

/*
 * The mail contract (MAIL-001, decision 0027): what the module asks of a mailbox, whichever provider holds it. Each
 * provider declares its abilities; the service never asks one for what it says it cannot do, and says so to the
 * person instead. A provider is told which mailbox and is handed its credential, opened from the secrets for this
 * call only; it never keeps one. What it answers is raw: the service cleans HTML and checks access.
 */

/**
 * The provider refused the credential the workspace holds for a mailbox, or the workspace no longer holds one. The
 * caller is signed in to the workspace; the mailbox must be bound or set up again. So the refusal is
 * `precondition_failed`: `unauthenticated` would tell a program, the command line or the page that its own sign-in is
 * gone. The service marks a bound mailbox for connecting again on this refusal alone.
 */
export class CredentialRefused extends WorkspaceError {
  constructor(message: string) {
    super("precondition_failed", message);
    this.name = "CredentialRefused";
  }
}

/** A mailbox with what reaches it: its record and its credential, opened for one call. */
export interface ProviderAccount {
  mailbox: MailboxRecord;
  credential?: string;
  /** For Stalwart: the instance's JMAP address. */
  address?: string;
}

/** A message to send or keep as a draft, composed by the service. */
export interface OutgoingMessage {
  from: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  text: string;
  html?: string;
  /** Files uploaded to the provider first. */
  attachments: OutgoingAttachment[];
  /** Files the workspace composed, such as an attached message as `.eml`. */
  files: { name: string; type: string; bytes: Uint8Array }[];
  /** Without brackets. Made by the workspace before anything is submitted, so that a retry can look for it. */
  messageId: string;
  inReplyTo?: string;
  references?: string[];
}

export interface Submitted { submissionId?: string; emailId?: string }

export interface MessageChange { unread?: boolean; starred?: boolean; folder?: string; trash?: boolean }

export interface MailProvider {
  readonly kind: ProviderKind;
  readonly abilities: ProviderAbilities;
  /** Whether the credential still opens the mailbox; throws `CredentialRefused` with the reason when not. */
  test(account: ProviderAccount): Promise<void>;
  folders(account: ProviderAccount): Promise<Folder[]>;
  threads(account: ProviderAccount, query: MailQuery): Promise<ThreadPage>;
  /** The messages of a conversation, oldest first. */
  thread(account: ProviderAccount, threadId: string): Promise<Message[]>;
  message(account: ProviderAccount, id: string): Promise<Message>;
  update(account: ProviderAccount, ids: string[], change: MessageChange): Promise<void>;
  blob(account: ProviderAccount, blobId: string): Promise<{ bytes: Uint8Array; type: string }>;
  upload(account: ProviderAccount, bytes: Uint8Array, type: string): Promise<string>;
  /** The message as it was received, for `.eml` (MAIL-040). */
  original(account: ProviderAccount, id: string): Promise<Uint8Array>;
  /** Keeps a draft, replacing `replaces` when given; answers its id. */
  saveDraft(account: ProviderAccount, message: OutgoingMessage, replaces?: string): Promise<string>;
  removeDraft(account: ProviderAccount, id: string): Promise<void>;
  /** Submits a message. `signal` ends the wait; the provider may still have taken it, which `findSent` tells. */
  send(account: ProviderAccount, message: OutgoingMessage, signal: AbortSignal): Promise<Submitted>;
  /** A submission or a sent message with this Message-ID, made before (MAIL-021). */
  findSent(account: ProviderAccount, messageId: string): Promise<Submitted | undefined>;
  /** Each recipient's delivery, where the provider declares `deliveryStatus` (MAIL-030 to MAIL-032). */
  delivery?(account: ProviderAccount, submitted: Submitted): Promise<DeliveryRecord[]>;
}

/** Abilities with every missing one given its reason. */
export function abilitiesOf(given: Omit<ProviderAbilities, "unsupported">, reasons: Record<string, string>): ProviderAbilities {
  return { ...given, unsupported: reasons };
}
