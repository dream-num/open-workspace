import type { EventDefinition } from "@open-workspace/core/event";

/*
 * Mail's contract (E1; MAIL-001, MAIL-003, MAIL-004; decision 0027). One contract and several providers: Stalwart over
 * JMAP first, Gmail, Microsoft 365 and IMAP with SMTP after it (E3). Each provider declares what it can do, and what one
 * cannot do is shown unavailable with the reason, never imitated (COM-08). The provider holds the mail; the workspace
 * keeps bindings, the state of sends, delivery metadata and audit events, never a copy of a mail store.
 */

/** The demonstration domain of the local test (MAIL-011). `.test` is reserved and never reaches the internet (RFC 2606). */
export const MAIL_TEST_DOMAIN = "openworkspace.test";
/** The two people the local test makes, in the order Web Mail opens them: Alice's inbox first. */
export const MAIL_TEST_PEOPLE = [{ local: "alice", name: "Alice" }, { local: "bob", name: "Bob" }] as const;

/** Whether an address is in the demonstration domain, which is all a test instance accepts and delivers. */
export const isTestAddress = (address: string) => address.trim().toLowerCase().endsWith(`@${MAIL_TEST_DOMAIN}`);

/**
 * How an organization's self-hosted mail stands (MAIL-003): none, the local test on this machine, or an instance of its
 * own connected over the network.
 */
export const mailModes = ["off", "test", "connected"] as const;
export type MailMode = (typeof mailModes)[number];

/** What a mailbox lives in. */
export const mailProviderKinds = ["stalwart", "gmail", "microsoft", "imap"] as const;
export type MailProviderKind = (typeof mailProviderKinds)[number];

/** What a provider may be able to do (MAIL-001). Each is declared, never guessed from the provider's name. */
export const mailAbilities = ["sharedMailboxes", "sendAs", "deliveryStatus", "serverSearch", "push", "original", "manageAccounts"] as const;
export type MailAbility = (typeof mailAbilities)[number];
export type MailAbilities = Record<MailAbility, boolean>;

/** What one provider does not do, with why, for the page to show it disabled with the reason. */
export interface MailAbilityState { ability: MailAbility; available: boolean; reason?: string }

/** A mailbox a person may use, as the menu of mailboxes lists it (MAIL-022). */
export interface Mailbox {
  /** The full address, which is also how the mailbox is named to capabilities. */
  address: string;
  name: string;
  provider: MailProviderKind;
  kind: "personal" | "shared" | "delegated";
  /** What the person may do here: reading, sending as the address, managing members (MAIL-024). */
  rights: { read: boolean; sendAs: boolean; manage: boolean };
}

/**
 * The workspace's record that a person may use a mailbox, with the credential the server keeps for it (MAIL-007). The
 * credential is a reference to a sealed secret: it never reaches the browser or a log. Stored from E2 on.
 */
export interface Binding {
  user: string;
  provider: MailProviderKind;
  address: string;
  secret?: string;
  state: "active" | "reconnect";
  createdAt: number;
}

/** A message to send. `send` is the id the workspace keeps until the outcome is known (MAIL-021). */
export interface OutgoingMessage {
  send: string;
  /** The message's Message-ID, made by the workspace before it is submitted, so that a retry finds the first. */
  messageId: string;
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
}

/** What became of one recipient when a send was submitted. Delivery after that is a delivery record's (E4). */
export interface RecipientOutcome { address: string; state: "accepted" | "refused"; reply?: string }

export interface SendOutcome {
  send: string;
  messageId: string;
  /** The provider's id of the submission, where it gives one. */
  submission?: string;
  /** `submitted` when every recipient was accepted, `partial` when some were, `refused` when none was. */
  state: "submitted" | "partial" | "refused";
  recipients: RecipientOutcome[];
}

/** One recipient's delivery, as MAIL-030 names its states. Kept without content (MAIL-031). Built in E4. */
export interface DeliveryRecord {
  send: string;
  recipient: string;
  status: "queued" | "retrying" | "delivered" | "accepted" | "bounced" | "unavailable";
  reason?: string;
  attempts: number;
  at: number;
}

/** A message as a list shows it: who, what and when, never its body. */
export interface MailSummary {
  id: string;
  messageId?: string;
  from: string;
  to: string[];
  subject: string;
  receivedAt: number;
  preview: string;
  unread: boolean;
}

/** Whether a provider answers now, and if not, why, for a person who can do something about it. */
export interface MailProviderState { configured: boolean; ready: boolean; reason?: string; server?: string }

/**
 * A provider. Calls name the organization and the mailbox; whether the caller may use that mailbox is the module's to
 * check before it asks (MAIL-004), so a provider never decides access.
 */
export interface MailProvider {
  readonly kind: MailProviderKind;
  readonly abilities: MailAbilities;
  state(workspace: string): Promise<MailProviderState>;
  /** The newest messages of a mailbox's inbox. */
  list(workspace: string, mailbox: string, query: { limit: number }): Promise<MailSummary[]>;
  send(workspace: string, mailbox: string, message: OutgoingMessage): Promise<SendOutcome>;
}

/** What `mail.status.get` answers, for anyone in the organization. */
export interface MailStatus {
  /** Whether this deployment offers self-hosted mail at all. */
  selfHosted: boolean;
  mode: MailMode;
  configured: boolean;
  ready: boolean;
  reason?: string;
  provider?: MailProviderKind;
  abilities: MailAbilityState[];
}

/** What `mail.admin.overview.get` answers, for the organization's administrators (MAIL-010). */
export interface MailOverview extends MailStatus {
  /** Where the instance is reached from the workspace's server. Never its credentials. */
  address?: string;
  domains: string[];
  accounts: number;
  /** In test mode, the demonstration mailboxes (MAIL-011). */
  testMailboxes: { address: string; name: string }[];
  /** The command that sets up the local test on the machine the workspace runs on. */
  testCommand: string;
}

/** One step of a connection test and how it went. */
export interface MailCheck { step: "session" | "domains" | "send" | "receive" | "outside"; ok: boolean; detail?: string }
export interface MailConnectionTest { ok: boolean; mode: MailMode; checks: MailCheck[] }

export const MAIL_TEST_COMMAND = "open-workspace add mail --test";

const string = (description: string) => ({ type: "string", description });

/** What Mail publishes (EVT-05). */
export const mailEvents: EventDefinition[] = [{
  type: "mail.connection.tested", version: 1,
  description: "An administrator tested the organization's mail instance. In test mode the test sent a message from Alice to Bob and one outside the demonstration domain, which must be refused.",
  data: {
    type: "object", required: ["mode", "ok"],
    properties: {
      mode: { type: "string", enum: [...mailModes], description: "The mode the instance was tested in." },
      ok: { type: "boolean", description: "Whether every check passed." },
      failed: { type: "array", items: { type: "string" }, description: "The checks that did not pass: session, domains, send, receive or outside." },
      address: string("The instance's address as the workspace reaches it."),
    },
  },
}];
