import type { SenderRecord } from "@open-workspace/core/notification";
import { token } from "./module.ts";

export type { SenderRecord };

/*
 * Mail the workspace sends of its own accord: a link to make an account, a link to get back into one (K7). Whatever
 * sends mail for the deployment provides it; until something does, the port is absent, and every module that asks
 * says so instead of pretending a message left. Modules name the port and never the means, so the mail module or a
 * plain SMTP relay can answer it without anyone else changing.
 *
 * The notifications package provides it (K3, the owner's decision of 2026-11-25): an organization's administrators
 * choose in Admin how its mail leaves, through its own mail server or an outside SMTP relay, and from which address.
 * Present, the port may still not send for an organization that chose nothing: `ready` says so beforehand, and `send`
 * refuses with `not_configured`.
 */
export interface OutboundMail {
  /**
   * Sends one message to one address. `text` is plain text. A message may carry a single-use link, so neither the
   * provider nor whoever calls logs its body. A provider may queue it and answer once it is queued.
   * A workspace-scoped key lets an outbox subscriber reserve the same delivery across event replay.
   */
  send(message: OutboundMessage, options?: { idempotencyKey: string }): Promise<void>;
  /** Resolve the organization’s route before a caller takes its write lock. The returned function queues sealed mail in that caller’s transaction. */
  prepare?(workspace: string): Promise<(message: Omit<OutboundMessage, "workspace">) => Promise<void>>;
  /**
   * Whether mail leaves now: the organization's when `workspace` is given, otherwise mail that belongs to no
   * organization. A provider without it sends whenever it is present. Added by K3.
   */
  ready?(workspace?: string): Promise<boolean>;
  /**
   * Adds what the provider needs to know and cannot read itself, while the modules start, as the directory's sources
   * register (directory.ts): the organization module answers an organization's name and verified domains, a module that
   * runs an organization's own mail server offers it. The module that registers names the port as optional, so it
   * starts after the provider and the provider depends on nobody. Added by K3.
   */
  register?(source: OutboundMailSource): void;
}

/** One message the workspace sends. Everything but the first three was added by G7 or K3 and may be ignored by an older provider. */
export interface OutboundMessage {
  to: string;
  subject: string;
  text: string;
  /** The language the text is written in, for Content-Language (RFC 3282): the recipient's, as the message was rendered for them. */
  language?: string;
  /**
   * An iCalendar object with its iTIP method (RFC 5545, RFC 5546), sent as a `text/calendar; method=…` part beside the
   * text, as mail programs expect an invitation, a change or a cancellation.
   */
  calendar?: { method: "REQUEST" | "CANCEL" | "REPLY"; content: string };
  /**
   * The organization the message is sent for (K3): its settings decide how it leaves, and its name and domain whom it
   * is from. Absent, it belongs to no organization.
   */
  workspace?: string;
}

/** What a module registers with the provider of `OUTBOUND_MAIL`. */
export interface OutboundMailSource {
  organizations?: OrganizationFacts;
  server?: OrganizationMailServer;
}

/** An organization as the workspace's own mail names it. */
export interface OrganizationFacts {
  /** Its name, and the domains it verified, the one verified first first: that one is its primary domain. */
  organization(workspace: string): Promise<{ name: string; domains: string[] } | undefined>;
}

/**
 * An organization's own mail server, offered for the workspace's own mail by the module that runs it (the mail
 * module's native mail server). The provider submits through it and never reads its credentials.
 */
export interface OrganizationMailServer {
  /** The module that offers it, for the reasons given when it cannot send. */
  module: string;
  /** Whether it takes the organization's mail now, and if not, why, in a sentence for an administrator. */
  state(workspace: string): Promise<{ ready: true; host?: string } | { ready: false; reason: string }>;
  /** Submits one message from `from`. Throws when the server refuses or cannot be reached. */
  submit(workspace: string, message: OutboundMessage & { from: { address: string; name?: string } }): Promise<void>;
  /** The DNS records the server needs for a domain to send as it, with the values it knows, such as its DKIM key. */
  records?(workspace: string, domain: string): Promise<SenderRecord[]>;
}

/** Local delivery must never fall back to an external sign-in address. */
export const LOCAL_MAILBOXES = token<(workspace: string) => Promise<Map<string, string>>>("workspace.local-mailboxes", "active personal mailboxes by user");

export const OUTBOUND_MAIL = token<OutboundMail>("workspace.outbound-mail", "mail the workspace sends of its own accord");
